import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitAuthEnv, type GitHub } from './github.js';
import { changeFileName, identity, leaksSecret, type ChangeReport, type LeadReport } from './pipeline.js';
import { prTitle } from './pr-body.js';
import { git } from './scan.js';

/** A shipped change of a dry run that Peter kept: its diff file is still in the folder. */
export interface ReviewedChange {
  change: ChangeReport;
  diffPath: string;
  title: string;
  body: string;
}

export interface ReviewedDryRun {
  report: LeadReport;
  approved: ReviewedChange[];
  /** Branches whose diff file was deleted during review. */
  rejected: string[];
}

/** Title and body from a dry-run `.md` file: the first `# ` line is the title, the rest is the body. */
export function parsePrMarkdown(text: string): { title: string; body: string } | null {
  const match = /^# (.+)\n/.exec(text);
  if (!match?.[1]) return null;
  return { title: match[1].trim(), body: text.slice(match[0].length).trim() };
}

/**
 * Reads a dry-run folder after review. A change is approved while its `.diff` file exists; deleting the file rejects it.
 * The `.md` file may be edited: its title and body are what the pull request gets.
 */
export async function loadReviewedDryRun(dir: string): Promise<ReviewedDryRun> {
  const reportPath = path.join(dir, 'report.json');
  if (!existsSync(reportPath)) throw new Error(`no report.json in ${dir}: not a dry-run folder`);
  const report = JSON.parse(await readFile(reportPath, 'utf8')) as LeadReport;
  const approved: ReviewedChange[] = [];
  const rejected: string[] = [];
  for (const change of report.shipped) {
    const name = changeFileName(change.branch);
    const diffPath = path.join(dir, `${name}.diff`);
    if (!existsSync(diffPath)) {
      rejected.push(change.branch);
      continue;
    }
    const md = await readFile(path.join(dir, `${name}.md`), 'utf8').catch(() => '');
    const parsed = parsePrMarkdown(md);
    approved.push({ change, diffPath, title: parsed?.title ?? prTitle(change), body: parsed?.body ?? change.prBody ?? '' });
  }
  return { report, approved, rejected };
}

export interface PublishDeps {
  github: GitHub;
  githubToken: string;
  log: (line: string) => void;
  /** Where repositories are cloned from and pushed to. Tests point it at local bare repositories. */
  remoteBase?: string;
}

/**
 * Opens the approved changes of a reviewed dry run as pull requests, with the same guards as a full run.
 * Each diff is applied to the current default branch; a diff that no longer applies is dropped, never forced.
 * Returns the lead report with what was opened (`shipped`, with `prUrl`) and what was not (`dropped`).
 */
export async function publishDryRun(reviewed: ReviewedDryRun, deps: PublishDeps): Promise<LeadReport> {
  const { github, log } = deps;
  const remoteBase = deps.remoteBase ?? 'https://github.com';
  const source = reviewed.report;
  const rejected = source.shipped.filter((c) => reviewed.rejected.includes(c.branch));
  const report: LeadReport = {
    ...source,
    outcome: 'nothing_shipped',
    shipped: [],
    dropped: [...rejected.map((c) => ({ ...c, gate: { ...c.gate, reasons: ['rejected in review'] } })), ...source.dropped],
    costUsd: 0,
  };
  if (reviewed.approved.length === 0) return { ...report, reason: 'no change approved' };

  const botLogin = await github.login();
  const info = await github.repo(source.repo);
  if (await github.hasFixerPr(source.repo, botLogin)) return { ...report, outcome: 'skipped', reason: 'already fixed: a fixer pull request exists' };
  if (info.private && !info.canPush) return { ...report, outcome: 'skipped', reason: 'private repository and the bot is not a collaborator' };

  const dir = await mkdtemp(path.join(tmpdir(), 'fixer-open-'));
  const repo = path.join(dir, 'repo');
  const auth = gitAuthEnv(deps.githubToken);
  try {
    await git(dir, ['clone', '--quiet', '--no-tags', `${remoteBase}/${source.repo}.git`, repo], auth);
    const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();

    const ready: ReviewedChange[] = [];
    for (const item of reviewed.approved) {
      const drop = (reason: string): void => {
        report.dropped.push({ ...item.change, gate: { ...item.change.gate, passed: false, reasons: [reason] } });
        log(`dropped ${item.change.branch}: ${reason}`);
      };
      const diff = await readFile(item.diffPath, 'utf8');
      if (diff.trim() === '') {
        drop('the diff file is empty');
        continue;
      }
      if (leaksSecret(diff)) {
        drop('the change contains a credential value');
        continue;
      }
      await git(repo, ['checkout', '--quiet', '--force', '--detach', base]);
      await git(repo, ['clean', '-fdxq']);
      try {
        await git(repo, ['apply', '--index', '--whitespace=nowarn', item.diffPath]);
      } catch {
        drop(`the diff no longer applies to ${info.defaultBranch}`);
        continue;
      }
      await git(repo, ['checkout', '--quiet', '-B', item.change.branch]);
      await git(repo, ['commit', '--quiet', '--no-verify', '-m', item.title], identity());
      ready.push(item);
    }

    if (ready.length > 0) {
      const pushTo = info.private ? source.repo : await github.fork(source.repo);
      for (const item of ready) {
        const { branch } = item.change;
        await git(repo, ['push', '--quiet', '--force', `${remoteBase}/${pushTo}.git`, `${branch}:refs/heads/${branch}`], auth);
        const prUrl = await github.openPr(source.repo, {
          title: item.title,
          head: info.private ? branch : `${botLogin}:${branch}`,
          base: info.defaultBranch,
          body: item.body,
        });
        report.shipped.push({ ...item.change, prBody: item.body, prUrl });
        log(`opened ${branch}`);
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
