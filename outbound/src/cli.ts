import { parseArgs } from 'node:util';
import { DEFAULT_API_BASE, listLeadNames, loadToken, postLead, type LeadPayload } from './api.js';
import { loadDepClassifier } from './deps.js';
import { hasPaymentsOrAuth, MIN_COMMITS, pushedRecently, MAX_PUSH_AGE_DAYS } from './filter.js';
import { outreachFinding, runSummary } from './finding.js';
import { DEFAULT_SIGNALS, discover, ghApi, hasMoreCommits, readRepoFiles, type Candidate, type Signal } from './github.js';
import { enrichContact, homepageUrl, pageFetcher, probeHomepage } from './homepage.js';
import { notLiveProduct, SkipTally } from './qualify.js';
import { leadReportHtml } from './report.js';
import { outboundPackageCache, scanRepo } from './scan.js';

const USAGE = `Usage: npm --prefix outbound run find -- [--limit 10] [--signals lovable,v0,bolt] [--max-scans 60] [--dry-run]

Finds public AI-built GitHub repos with a live product and an outreach-worthy finding (a committed secret, a critical or high advisory in a production dependency, a failing install or build), skips repos already in the lead queue, scans the rest (static layer first, then a full run for those with such a finding or a users signal on the homepage, every step in the health:1.0 image) and POSTs each lead to the app. Skip reasons are counted in the run summary. Nothing is sent to anyone. Needs gh logged in, Docker with health:1.0 built, and AIMEKO_TOKEN (env or ~/ServerRoot/.env.agents). LEADS_API_BASE overrides ${DEFAULT_API_BASE}.`;

const SIGNALS: Record<string, Signal> = { lovable: 'LOVABLE', v0: 'V0', bolt: 'BOLT', replit: 'REPLIT' };

interface Lead {
  candidate: Candidate;
  payload: LeadPayload;
}

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

async function qualify(candidate: Candidate, now: Date): Promise<string | null> {
  const notLive = notLiveProduct(candidate.homepage, { name: candidate.fullName, description: candidate.description, isTemplate: candidate.isTemplate });
  if (notLive) return notLive;
  if (!pushedRecently(candidate.pushedAt, now)) return `not pushed in ${MAX_PUSH_AGE_DAYS} days`;
  if (!(await hasMoreCommits(ghApi, candidate.fullName, MIN_COMMITS))) return `${MIN_COMMITS} commits or fewer`;
  const files = await readRepoFiles(ghApi, candidate.fullName);
  if (!files) return 'file tree unreadable';
  if (!hasPaymentsOrAuth(files.packageJsons, files.paths)) return 'no payments or auth signs';
  return null;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      limit: { type: 'string', default: '10' },
      signals: { type: 'string', default: DEFAULT_SIGNALS.map((s) => s.toLowerCase()).join(',') },
      'max-scans': { type: 'string', default: '60' },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    log(USAGE);
    return 0;
  }
  const limit = Number(values.limit);
  const maxScans = Number(values['max-scans']);
  const signals = (values.signals ?? '').split(',').map((s) => SIGNALS[s.trim().toLowerCase()]);
  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(maxScans) || maxScans < 1 || signals.some((s) => s === undefined)) {
    log(USAGE);
    return 1;
  }

  const token = loadToken();
  if (!token && !values['dry-run']) {
    log('AIMEKO_TOKEN is not set (env or ~/ServerRoot/.env.agents). Use --dry-run to scan without posting.');
    return 2;
  }
  const base = process.env.LEADS_API_BASE ?? DEFAULT_API_BASE;
  process.env.HEALTH_PACKAGE_CACHE = outboundPackageCache();

  let queued = new Set<string>();
  if (token) {
    queued = await listLeadNames(token, base);
    log(`${queued.size} repos already in the lead queue`);
  } else {
    log('no AIMEKO_TOKEN: not checking the lead queue for repos already scanned');
  }

  const now = new Date();
  const asOf = now.toISOString().slice(0, 10);
  const since = new Date(now.getTime() - MAX_PUSH_AGE_DAYS * 86_400_000).toISOString().slice(0, 10);
  const candidates = await discover(ghApi, signals as Signal[], since, 50);
  log(`${candidates.length} candidates from ${signals.join(', ')}`);

  const leads: Lead[] = [];
  const skipped = new SkipTally();
  const skip = (name: string, reason: string): void => {
    skipped.add(reason);
    log(`skip ${name}: ${reason}`);
  };
  const fetchPage = pageFetcher();
  let scans = 0;
  for (const candidate of candidates) {
    if (leads.length >= limit || scans >= maxScans) break;
    if (queued.has(candidate.fullName)) {
      skip(candidate.fullName, 'already in leads');
      continue;
    }
    const reason = await qualify(candidate, now);
    if (reason) {
      skip(candidate.fullName, reason);
      continue;
    }
    const homepage = homepageUrl(candidate.homepage ?? '');
    const probe = await probeHomepage(homepage, fetchPage);
    if (!probe.loads) {
      skip(candidate.fullName, 'homepage does not load');
      continue;
    }
    const classify = await loadDepClassifier(ghApi, candidate.fullName);
    scans++;
    try {
      let previewSkip = '';
      const { full: run } = await scanRepo(candidate.fullName, asOf, (preview) => {
        const outreach = outreachFinding(preview, classify);
        // A failing install or build only shows in the full run, so a homepage with users signs earns one too.
        const go = 'finding' in outreach || probe.usersSignals.length > 0;
        if (go) log(`full scan ${candidate.fullName}`);
        else previewSkip = outreach.skip;
        return go;
      });
      if (!run) {
        skip(candidate.fullName, `no users signal, preview: ${previewSkip}`);
        continue;
      }
      const outreach = outreachFinding(run, classify);
      if ('skip' in outreach || !run.health) {
        skip(candidate.fullName, 'skip' in outreach ? outreach.skip : 'no health score');
        continue;
      }
      const contact = await enrichContact(ghApi, candidate.owner, probe, fetchPage);
      leads.push({
        candidate,
        payload: {
          repoFullName: candidate.fullName,
          repoUrl: candidate.url,
          homepage,
          owner: candidate.owner,
          signal: candidate.signal,
          lastPushAt: candidate.pushedAt,
          health: Math.round(run.health.displayed),
          band: run.health.band,
          ...outreach.finding,
          ...contact,
          hasUsersSignal: probe.usersSignals.length > 0,
          usersSignals: probe.usersSignals,
          run: runSummary(run, candidate.signal),
          reportHtml: leadReportHtml(run),
        },
      });
      log(`lead ${candidate.fullName}: rank ${outreach.finding.severityRank}${contact.contactSource ? `, email from ${contact.contactSource}` : ', no email'}`);
    } catch (error) {
      skip(candidate.fullName, `scan failed (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  leads.sort((a, b) => a.payload.severityRank - b.payload.severityRank || b.payload.lastPushAt.localeCompare(a.payload.lastPushAt));

  let failures = 0;
  for (const { payload } of leads) {
    if (values['dry-run'] || !token) continue;
    try {
      await postLead(payload, token, base);
    } catch (error) {
      failures++;
      log(`post failed for ${payload.repoFullName}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const [i, { payload }] of leads.entries()) {
    const where = payload.findingFile ? `${payload.findingFile}${payload.findingLine ? `:${payload.findingLine}` : ''}` : (payload.findingDetail ?? payload.findingParam);
    console.log(`${i + 1}. ${payload.repoFullName}  ${payload.homepage}  [${payload.findingParam}] ${where}`);
  }
  log(`${leads.length} qualifying leads of ${scans} scans${values['dry-run'] ? ' (dry run, nothing posted)' : ''}${leads.length < limit ? `, fewer than the ${limit} asked for` : ''}`);
  if (skipped.total > 0) log(`${skipped.total} skipped:\n${skipped.lines().join('\n')}`);
  return failures > 0 ? 3 : 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    log(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
