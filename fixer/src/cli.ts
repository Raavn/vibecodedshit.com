import { parseArgs } from 'node:util';
import { fetchFixability, listPaidLeads, loadToken, notify, writeBack } from './api.js';
import { acquireLock } from './cloud.js';
import { loadConfig } from './config.js';
import { createGitHub } from './github.js';
import { processLead, summaryLine, writebackFor, writeDryRun, type LeadReport } from './pipeline.js';
import { loadReviewedDryRun, publishDryRun } from './publish.js';
import { loadRubrics } from './rubric.js';
import { createScanner } from './scan.js';

const USAGE = `Usage: npm --prefix fixer run fix -- [--dry-run] [--lead <id>]
       npm --prefix fixer run fix -- --open <dry-run folder>

For each paid lead without a fixer pull request: clones the repository, runs a full health scan, lets the agent fix each AI-solvable parameter under 100, gates every change on a rescan, and opens the changes that pass as pull requests. --dry-run writes the diffs, PR bodies and a report under FIXER_DRY_RUN_DIR instead, opens nothing and writes nothing back. --lead runs one lead. Needs AIMEKO_TOKEN, ANTHROPIC_API_KEY, GH_TOKEN (optional in a dry run) and Docker with health:1.0 built (outside the fixer image).

--open opens the pull requests of one reviewed dry-run folder: every change whose .diff file is still there, with the title and body from its .md file (edit them freely), applied to the current default branch. Delete a .diff file to reject that change. Then it writes back and sends the Telegram summary like a full run. Needs AIMEKO_TOKEN and GH_TOKEN; no agent, no scan, no Docker.`;

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString()} ${message}\n`);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      lead: { type: 'string' },
      open: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const dryRun = values['dry-run'];
  if (values.open !== undefined && (dryRun || values.lead !== undefined)) {
    log('--open takes no --dry-run or --lead: the folder names the lead');
    return 1;
  }
  const lock = await acquireLock();
  if (lock === 'held') {
    log('another execution holds the lock, exiting');
    return 0;
  }
  try {
    return values.open !== undefined ? await open(values.open) : await run(dryRun, values.lead);
  } finally {
    await lock?.release();
  }
}

async function run(dryRun: boolean, leadId: string | undefined): Promise<number> {
  const config = loadConfig();
  const token = loadToken();
  if (!token) {
    log('AIMEKO_TOKEN is not set');
    return 1;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    log('ANTHROPIC_API_KEY is not set');
    return 1;
  }
  const githubToken = process.env.GH_TOKEN?.trim() || null;
  if (!githubToken && !dryRun) {
    log('GH_TOKEN is not set');
    return 1;
  }

  const fixability = await fetchFixability(token, config.apiBase, config.methodologyVersion);
  const aiSolvable = new Set(fixability.filter((p) => p.aiSolvable).map((p) => p.id));
  let leads = await listPaidLeads(token, config.apiBase);
  if (leadId) leads = leads.filter((l) => l.id === leadId);
  if (leads.length === 0) {
    log(leadId ? `no paid lead with id ${leadId}` : 'no paid leads');
    return leadId ? 1 : 0;
  }

  const deps = {
    config,
    scanner: createScanner(config),
    rubrics: loadRubrics(config.methodologyVersion),
    aiSolvable,
    github: githubToken ? createGitHub(githubToken) : null,
    githubToken,
    dryRun,
    log,
  };
  const reports: LeadReport[] = [];
  for (const lead of leads) {
    log(`lead ${lead.id}`);
    const report = await processLead(lead, { ...deps, log: (line) => log(`lead ${lead.id}: ${line}`) });
    reports.push(report);
    log(`lead ${lead.id}: ${report.outcome}`);
    if (dryRun) {
      log(`dry run written to ${await writeDryRun(report, config.dryRunDir)}`);
      continue;
    }
    if (report.outcome === 'skipped') continue;
    await writeBack(lead.id, writebackFor(report), token, config.apiBase);
  }

  const acted = reports.filter((r) => r.outcome !== 'skipped');
  if (!dryRun && acted.length > 0) {
    await notify(`Fixer: ${acted.length} lead(s)\n${acted.map(summaryLine).join('\n')}`, token, config.notifyBase);
  }
  return reports.some((r) => r.outcome === 'error') ? 1 : 0;
}

/** Opens the pull requests of a reviewed dry run, then writes back and notifies as a full run does. */
async function open(dir: string): Promise<number> {
  const config = loadConfig();
  const token = loadToken();
  if (!token) {
    log('AIMEKO_TOKEN is not set');
    return 1;
  }
  const githubToken = process.env.GH_TOKEN?.trim();
  if (!githubToken) {
    log('GH_TOKEN is not set');
    return 1;
  }
  const reviewed = await loadReviewedDryRun(dir);
  const { leadId } = reviewed.report;
  log(`lead ${leadId}: ${reviewed.approved.length} approved, ${reviewed.rejected.length} rejected`);
  const report = await publishDryRun(reviewed, { github: createGitHub(githubToken), githubToken, log: (line) => log(`lead ${leadId}: ${line}`) });
  log(`lead ${leadId}: ${summaryLine(report)}`);
  if (report.outcome === 'skipped') return 0;
  await writeBack(leadId, writebackFor(report), token, config.apiBase);
  await notify(`Fixer: 1 lead(s)\n${summaryLine(report)}`, token, config.notifyBase);
  return report.outcome === 'error' ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    log(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
