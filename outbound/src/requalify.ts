import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_API_BASE,
  LEAD_STATUSES,
  listLeads,
  loadToken,
  patchLead,
  postLead,
  RouteMissingError,
  storedToPayload,
  type LeadPatch,
  type LeadStatus,
  type StoredLead,
} from './api.js';
import { loadDepClassifier } from './deps.js';
import { ghApi, repoInfo, type Gh } from './github.js';
import { enrichContact, pageFetcher, probeHomepage, type FetchPage } from './homepage.js';
import { notLiveProduct, osvSeverity, SkipTally, storedFindingSkip, type OsvSeverity } from './qualify.js';

const USAGE = `Usage: npm --prefix outbound run requalify -- [--status NEW] [--dry-run]

Re-applies the lead rules to leads already in the queue (GET /api/ai/leads): outreach-worthy top finding, live product
(custom-domain homepage that loads, not a template) and contact enrichment. A lead that fails is set to SKIPPED with its
reason through PATCH /api/ai/leads/<id>; nothing is deleted. Needs gh logged in and AIMEKO_TOKEN. LEADS_API_BASE
overrides ${DEFAULT_API_BASE}.`;

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

export type Decision = { skip: string } | { keep: LeadPatch };

export interface RequalifyDeps {
  gh: Gh;
  fetchPage: FetchPage;
  severity: OsvSeverity;
}

/** The rules of the finder, cheapest first, for one stored lead: what to PATCH onto it. */
export async function requalifyLead(lead: StoredLead, deps: RequalifyDeps): Promise<Decision> {
  const info = await repoInfo(deps.gh, lead.repoFullName);
  if (!info) return { skip: 'repo gone or private' };
  if (info.archived) return { skip: 'repo archived' };
  const notLive = notLiveProduct(lead.homepage, info);
  if (notLive) return { skip: notLive };
  const classify = await loadDepClassifier(deps.gh, lead.repoFullName);
  const findingSkip = await storedFindingSkip(lead, classify, deps.severity);
  if (findingSkip) return { skip: findingSkip };
  const probe = await probeHomepage(lead.homepage, deps.fetchPage);
  if (!probe.loads) return { skip: 'homepage does not load' };

  const keep: LeadPatch = { hasUsersSignal: probe.usersSignals.length > 0, usersSignals: probe.usersSignals };
  const contact = await enrichContact(deps.gh, lead.owner, probe, deps.fetchPage);
  if (contact.contactEmail && contact.contactSource && (!lead.contactEmail || lead.contactEmail.toLowerCase() === contact.contactEmail.toLowerCase())) {
    keep.contactEmail = contact.contactEmail;
    keep.contactSource = contact.contactSource;
  }
  return { keep };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      status: { type: 'string', default: 'NEW' },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    log(USAGE);
    return 0;
  }
  const status = (values.status ?? '').toUpperCase() as LeadStatus;
  if (!LEAD_STATUSES.includes(status) || status === 'SKIPPED') {
    log(USAGE);
    return 1;
  }
  const token = loadToken();
  if (!token) {
    log('AIMEKO_TOKEN is not set (env or ~/ServerRoot/.env.agents).');
    return 2;
  }
  const base = process.env.LEADS_API_BASE ?? DEFAULT_API_BASE;
  const dryRun = values['dry-run'] ?? false;
  const leads = await listLeads(token, base, status);
  log(`${leads.length} ${status} leads to requalify${dryRun ? ' (dry run, nothing written)' : ''}`);

  const deps: RequalifyDeps = { gh: ghApi, fetchPage: pageFetcher(), severity: osvSeverity() };
  const skipped = new SkipTally();
  const sources = new SkipTally();
  let kept = 0;
  let patchMissing = false;
  let failures = 0;
  const unwritten: string[] = [];

  for (const lead of leads) {
    let decision: Decision;
    try {
      decision = await requalifyLead(lead, deps);
    } catch (error) {
      failures++;
      log(`error ${lead.repoFullName}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const patch: LeadPatch = 'skip' in decision ? { status: 'SKIPPED', skipReason: decision.skip } : decision.keep;
    if ('skip' in decision) {
      skipped.add(decision.skip);
      log(`skip ${lead.repoFullName}: ${decision.skip}`);
    } else {
      kept++;
      const newEmail = patch.contactEmail && !lead.contactEmail ? patch.contactEmail : null;
      if (newEmail && patch.contactSource) sources.add(patch.contactSource);
      log(`keep ${lead.repoFullName}: users signal ${patch.hasUsersSignal ? (patch.usersSignals ?? []).join('+') : 'none'}${newEmail ? `, email from ${patch.contactSource}` : ''}`);
    }
    if (dryRun) continue;

    try {
      if (!patchMissing) {
        await patchLead(lead.id, patch, token, base);
        continue;
      }
    } catch (error) {
      if (!(error instanceof RouteMissingError)) {
        failures++;
        log(`patch failed for ${lead.repoFullName}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      patchMissing = true;
      log(`${error.message}: skips are not written; new emails go through POST /api/ai/leads`);
    }
    // No PATCH route: the existing upsert can still store a found email (status is never touched by it).
    if (!('skip' in decision) && patch.contactEmail && !lead.contactEmail) {
      try {
        await postLead({ ...storedToPayload(lead), contactEmail: patch.contactEmail }, token, base);
      } catch (error) {
        failures++;
        log(`post failed for ${lead.repoFullName}: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if ('skip' in decision) {
      unwritten.push(lead.repoFullName);
    }
  }

  log(`${kept} kept, ${skipped.total} skipped of ${leads.length}`);
  if (skipped.total > 0) log(`skip reasons:\n${skipped.lines().join('\n')}`);
  if (sources.total > 0) log(`new emails by source:\n${sources.lines().join('\n')}`);
  if (unwritten.length > 0) log(`${unwritten.length} skips not written (no PATCH route): set them to SKIPPED in /admin/leads`);
  return failures > 0 ? 3 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      log(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
