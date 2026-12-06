import { existsSync, readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RESCAN_TOOL, runAgent } from './agent.js';
import { splitPatch, type FixWriteback, type PaidLead } from './api.js';
import { BRANCH_PREFIX, secretValues, type FixerConfig } from './config.js';
import { evaluateGate, fixTargets, GATED_STEPS, type GateResult, type ScoreChange } from './gate.js';
import { gitAuthEnv, type GitHub } from './github.js';
import { buildPrBody, prTitle, type PrParam } from './pr-body.js';
import { buildFixPrompt, buildFoundationPrompt, SECRET_PARAMETER } from './prompt.js';
import type { ParameterRubric } from './rubric.js';
import { git, type Scanner } from './scan.js';
import type { ScanSummary } from './scan-types.js';

export interface LeadDeps {
  config: FixerConfig;
  scanner: Scanner;
  rubrics: Map<string, ParameterRubric>;
  aiSolvable: Set<string>;
  /** Null in a dry run without GH_TOKEN: public repos are cloned anonymously and nothing is pushed. */
  github: GitHub | null;
  githubToken: string | null;
  dryRun: boolean;
  log: (line: string) => void;
}

export interface ChangeReport {
  branch: string;
  kind: 'fix' | 'foundation';
  params: PrParam[];
  gate: GateResult;
  summary: string;
  costUsd: number;
  prBody?: string;
  prUrl?: string;
  /** The change against the default branch. Written to disk only in a dry run, never logged. */
  diff?: string;
}

export interface LeadReport {
  leadId: string;
  repo: string;
  outcome: 'fixed' | 'nothing_shipped' | 'skipped' | 'error';
  reason?: string;
  baselineHealth: number | null;
  shipped: ChangeReport[];
  dropped: ChangeReport[];
  costUsd: number;
  missingWritebackFields: string[];
}

/** Agent rules files a repository may already have, in the order the foundation change prefers them. */
export const RULES_FILES = ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md', '.cursorrules'];

const PIN_MARKER = /pins current behaviou?r/i;

/** Tracked symlinks that point outside the repository. The agent never runs on such a clone. */
export async function externalSymlinks(repo: string): Promise<string[]> {
  const out = await git(repo, ['ls-files', '-s', '-z']);
  const links = out
    .split('\0')
    .filter((l) => l.startsWith('120000 '))
    .map((l) => l.split('\t')[1] ?? '');
  return links.filter((rel) => {
    try {
      const target = path.resolve(path.dirname(path.join(repo, rel)), readlinkSync(path.join(repo, rel)));
      return !(target === repo || target.startsWith(`${repo}${path.sep}`));
    } catch {
      return false;
    }
  });
}

/** Commit author and committer for every fixer commit. */
export function identity(): Record<string, string> {
  const name = process.env.FIXER_GIT_NAME?.trim() || 'vibecodedshit fixer';
  const email = process.env.FIXER_GIT_EMAIL?.trim() || 'fixer@users.noreply.github.com';
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

/** Whether any secret value of the fixer appears in the change. Such a change is never committed. */
export function leaksSecret(diff: string): boolean {
  return secretValues().some((v) => diff.includes(v));
}

/** What the agent's rescan tool returns: target scores, the gate verdict and the end of every failing step's output. */
export function describeRescan(baseline: ScanSummary, candidate: ScanSummary, targets: string[], gate: GateResult): string {
  const lines: string[] = [];
  for (const id of targets) {
    const b = baseline.params.find((p) => p.id === id);
    const a = candidate.params.find((p) => p.id === id);
    lines.push(`${id}: ${b?.score ?? 'none'} → ${a?.score ?? 'none'} (${a?.status ?? 'missing'}${a?.reason ? `: ${a.reason}` : ''}), raw ${JSON.stringify(a?.raw ?? null)}`);
  }
  lines.push(gate.passed ? 'The gate passes.' : `The gate fails:\n${gate.reasons.map((r) => `- ${r}`).join('\n')}`);
  for (const step of candidate.steps) {
    if (step.status === 'ok' || !GATED_STEPS.has(step.step) || !step.tail) continue;
    lines.push(`\n${step.step} in ${step.cwd} (${step.status}):\n${step.tail}`);
  }
  return lines.join('\n');
}

/** Score rows for the foundation PR: every measured parameter whose score moved. */
function foundationScores(baseline: ScanSummary, candidate: ScanSummary): ScoreChange[] {
  return baseline.params
    .filter((p) => p.status === 'measured')
    .map((p) => ({ id: p.id, before: p.score ?? null, after: candidate.params.find((c) => c.id === p.id)?.score ?? null }))
    .filter((s) => s.before !== s.after);
}

interface Attempt {
  kind: 'fix' | 'foundation';
  branch: string;
  params: PrParam[];
  targets: string[];
  prompt: string;
}

interface Workspace {
  repo: string;
  base: string;
  baseline: ScanSummary;
  missingWritebackFields: string[];
  budget: { left: number };
}

/** One agent run on a fresh checkout of the default branch, committed to its branch and gated. Returns the change, shipped or dropped. */
async function attempt(a: Attempt, ws: Workspace, deps: LeadDeps): Promise<ChangeReport> {
  const { repo, base, baseline } = ws;
  const change: ChangeReport = { branch: a.branch, kind: a.kind, params: a.params, gate: { passed: false, reasons: [], improved: [] }, summary: '', costUsd: 0 };
  if (ws.budget.left <= 0) {
    change.gate.reasons.push('budget spent');
    return change;
  }
  await git(repo, ['checkout', '--quiet', '--force', '--detach', base]);
  await git(repo, ['clean', '-fdxq']);

  let rescans = 0;
  const rescan = async (): Promise<string> => {
    if (rescans >= deps.config.maxRescansPerFix) return `No rescans left (limit ${deps.config.maxRescansPerFix}). Finish now.`;
    rescans++;
    await git(repo, ['add', '-A']);
    if (leaksSecret(await git(repo, ['diff', '--cached', base]))) return 'The change contains a credential value. Remove it.';
    const tree = (await git(repo, ['write-tree'])).trim();
    const commit = (await git(repo, ['commit-tree', tree, '-p', base, '-m', 'wip'], identity())).trim();
    await git(repo, ['update-ref', 'refs/heads/fixer-wip', commit]);
    const scan = await deps.scanner.scan(repo, commit);
    return describeRescan(baseline, scan, a.targets, evaluateGate(baseline, scan, a.targets));
  };

  deps.log(`agent: ${a.branch}`);
  const run = await runAgent(a.prompt, repo, deps.config, ws.budget.left, rescan);
  ws.budget.left -= run.costUsd;
  change.summary = run.summary;
  change.costUsd = run.costUsd;

  await git(repo, ['add', '-A']);
  const diff = await git(repo, ['diff', '--cached', '--binary', base]);
  if (diff.trim() === '') {
    change.gate.reasons.push(run.stopped ? `agent stopped (${run.stopped}) with no change` : 'agent made no change');
    return change;
  }
  if (leaksSecret(diff)) {
    change.gate.reasons.push('the change contains a credential value');
    return change;
  }
  await git(repo, ['checkout', '--quiet', '-B', a.branch]);
  await git(repo, ['commit', '--quiet', '--no-verify', '-m', prTitle(a)], identity());
  const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();

  deps.log(`gate scan: ${a.branch}`);
  const candidate = await deps.scanner.scan(repo, head);
  change.gate = evaluateGate(baseline, candidate, a.targets);
  if (!change.gate.passed) return change;

  const added = (await git(repo, ['diff', '--name-only', '--diff-filter=A', base, head])).split('\n').filter(Boolean);
  const pinnedTests: string[] = [];
  for (const file of added) {
    const text = await readFile(path.join(repo, file), 'utf8').catch(() => '');
    if (PIN_MARKER.test(text.slice(0, 2000))) pinnedTests.push(file);
  }
  const rulesFile = RULES_FILES.find((f) => existsSync(path.join(repo, f)));
  const scores = a.kind === 'foundation' ? foundationScores(baseline, candidate) : change.gate.improved;
  change.prBody = buildPrBody({
    kind: a.kind,
    params: a.kind === 'foundation' ? scores.map((s) => ({ id: s.id, name: deps.rubrics.get(s.id)?.name ?? '' })) : a.params,
    scores,
    health: { before: baseline.health, after: candidate.health },
    summary: run.summary,
    pinnedTests: a.kind === 'foundation' ? pinnedTests : [],
    ...(rulesFile ? { rulesFile } : {}),
    missingWritebackFields: ws.missingWritebackFields,
    rotateSecret: a.targets.includes(SECRET_PARAMETER),
  });
  change.diff = diff;
  return change;
}

export async function processLead(lead: PaidLead, deps: LeadDeps): Promise<LeadReport> {
  const { config, github, log } = deps;
  const desired: FixWriteback = { fixStatus: 'NO_FIX', fixPrUrls: [], fixedAt: new Date().toISOString() };
  const report: LeadReport = {
    leadId: lead.id,
    repo: lead.repoFullName,
    outcome: 'nothing_shipped',
    baselineHealth: null,
    shipped: [],
    dropped: [],
    costUsd: 0,
    missingWritebackFields: splitPatch({ ...desired }).missingFields,
  };

  let botLogin: string | null = null;
  let repoPrivate = false;
  let defaultBranch: string | null = null;
  if (github) {
    botLogin = await github.login();
    const info = await github.repo(lead.repoFullName);
    repoPrivate = info.private;
    defaultBranch = info.defaultBranch;
    if (await github.hasFixerPr(lead.repoFullName, botLogin)) return { ...report, outcome: 'skipped', reason: 'already fixed: a fixer pull request exists' };
    if (info.private && !info.canPush) return { ...report, outcome: 'skipped', reason: 'private repository and the bot is not a collaborator' };
  }

  const dir = await mkdtemp(path.join(tmpdir(), 'fixer-'));
  const repo = path.join(dir, 'repo');
  const auth = deps.githubToken ? gitAuthEnv(deps.githubToken) : {};
  try {
    await git(dir, ['clone', '--quiet', '--no-tags', `https://github.com/${lead.repoFullName}.git`, repo], auth);
    const links = await externalSymlinks(repo);
    if (links.length > 0) return { ...report, outcome: 'skipped', reason: `${links.length} symlink(s) point outside the repository` };
    const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    defaultBranch ??= (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();

    log('baseline scan');
    const baseline = await deps.scanner.scan(repo, base);
    if (!baseline.valid) return { ...report, outcome: 'error', reason: `baseline scan invalid: ${baseline.invalidReason ?? ''}` };
    report.baselineHealth = baseline.health;
    const ws: Workspace = { repo, base, baseline, missingWritebackFields: report.missingWritebackFields, budget: { left: config.maxBudgetUsdPerLead } };

    const attempts: Attempt[] = [
      {
        kind: 'foundation',
        branch: `${BRANCH_PREFIX}foundation`,
        params: [],
        targets: [],
        prompt: buildFoundationPrompt(RULES_FILES.find((f) => existsSync(path.join(repo, f))) ?? null, RESCAN_TOOL, config.maxRescansPerFix),
      },
    ];
    for (const target of fixTargets(baseline, deps.aiSolvable)) {
      const rubric = deps.rubrics.get(target.id);
      if (!rubric) continue;
      attempts.push({
        kind: 'fix',
        branch: `${BRANCH_PREFIX}${rubric.id}-${rubric.key.replace(/_/g, '-')}`,
        params: [{ id: rubric.id, name: rubric.name }],
        targets: [rubric.id],
        prompt: buildFixPrompt({ rubric, baseline: target, groups: baseline.groups, rescanTool: RESCAN_TOOL, maxRescans: config.maxRescansPerFix }),
      });
    }
    for (const a of attempts) {
      const change = await attempt(a, ws, deps);
      report.costUsd += change.costUsd;
      (change.gate.passed ? report.shipped : report.dropped).push(change);
    }

    if (!deps.dryRun && github && botLogin && report.shipped.length > 0) {
      const pushTo = repoPrivate ? lead.repoFullName : await github.fork(lead.repoFullName);
      for (const change of report.shipped) {
        await git(repo, ['push', '--quiet', '--force', `https://github.com/${pushTo}.git`, `${change.branch}:refs/heads/${change.branch}`], auth);
        change.prUrl = await github.openPr(lead.repoFullName, {
          title: prTitle(change),
          head: repoPrivate ? change.branch : `${botLogin}:${change.branch}`,
          base: defaultBranch,
          body: change.prBody ?? '',
        });
        log(`opened ${change.branch}`);
      }
    }
    report.outcome = report.shipped.length > 0 ? 'fixed' : 'nothing_shipped';
    return report;
  } catch (err) {
    return { ...report, outcome: 'error', reason: err instanceof Error ? err.message : String(err) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The writeback the run would send for a lead. */
export function writebackFor(report: LeadReport): FixWriteback {
  const urls = report.shipped.map((c) => c.prUrl).filter((u): u is string => typeof u === 'string');
  const fixes = report.shipped.filter((c) => c.kind === 'fix').length;
  return {
    fixStatus: urls.length === 0 ? 'NO_FIX' : fixes > 0 && report.dropped.every((c) => c.kind === 'foundation') ? 'FIXED' : 'PARTIAL',
    fixPrUrls: urls,
    fixedAt: new Date().toISOString(),
  };
}

/** The file name, without extension, of a change's diff and PR body in a dry-run folder. */
export function changeFileName(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** Dry run: diffs, PR bodies and the report under `<dryRunDir>/<lead>-<time>/`, outside the repository. */
export async function writeDryRun(report: LeadReport, rootDir: string): Promise<string> {
  const dir = path.join(rootDir, `${report.leadId}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  await mkdir(dir, { recursive: true });
  for (const change of report.shipped) {
    const name = changeFileName(change.branch);
    await writeFile(path.join(dir, `${name}.diff`), change.diff ?? '');
    await writeFile(path.join(dir, `${name}.md`), `# ${prTitle(change)}\n\n${change.prBody ?? ''}\n`);
  }
  const strip = (c: ChangeReport): ChangeReport => ({ ...c, diff: undefined });
  await writeFile(path.join(dir, 'report.json'), `${JSON.stringify({ ...report, shipped: report.shipped.map(strip), dropped: report.dropped.map(strip) }, null, 2)}\n`);
  await writeFile(path.join(dir, 'report.md'), `${summaryLine(report)}\n`);
  return dir;
}

/** One line per lead for the Telegram summary and the dry-run report. */
export function summaryLine(r: LeadReport): string {
  const shipped = r.shipped
    .map((c) => (c.kind === 'foundation' ? 'foundation' : c.gate.improved.map((s) => `${s.id} ${s.before ?? '–'}→${s.after ?? '–'}`).join(', ')))
    .join('; ');
  const dropped = r.dropped
    .map((c) => `${c.kind === 'foundation' ? 'foundation' : c.params.map((p) => p.id).join(',')}: ${c.gate.reasons[0] ?? 'dropped'}`)
    .join('; ');
  return [
    `${r.repo}: ${r.outcome}${r.reason ? ` (${r.reason})` : ''}`,
    r.shipped.length ? `shipped ${r.shipped.length}: ${shipped}` : '',
    r.dropped.length ? `dropped ${r.dropped.length}: ${dropped}` : '',
    r.costUsd > 0 ? `$${r.costUsd.toFixed(2)}` : '',
  ]
    .filter(Boolean)
    .join(' | ');
}
