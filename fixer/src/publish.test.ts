import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GitHub } from './github.js';
import type { ChangeReport, LeadReport } from './pipeline.js';
import { loadReviewedDryRun, parsePrMarkdown, publishDryRun } from './publish.js';

const sh = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' });

const change = (branch: string, kind: ChangeReport['kind'] = 'fix'): ChangeReport => ({
  branch,
  kind,
  params: kind === 'fix' ? [{ id: '6.6', name: 'Commands documented for agents' }] : [],
  gate: { passed: true, reasons: [], improved: [] },
  summary: '',
  costUsd: 0,
});

function report(shipped: ChangeReport[]): LeadReport {
  return { leadId: 'lead-1', repo: 'owner/app', outcome: 'fixed', baselineHealth: 40, shipped, dropped: [], costUsd: 1.5, missingWritebackFields: [] };
}

function fakeGitHub(opts: { existingPr?: boolean; private?: boolean; canPush?: boolean } = {}): GitHub & { opened: { title: string; head: string; base: string; body: string }[] } {
  const opened: { title: string; head: string; base: string; body: string }[] = [];
  return {
    opened,
    login: async () => 'bot',
    repo: async (fullName) => ({ fullName, private: opts.private ?? false, defaultBranch: 'main', canPush: opts.canPush ?? false }),
    hasFixerPr: async () => opts.existingPr ?? false,
    fork: async () => 'bot/app',
    openPr: async (_fullName, pr) => {
      opened.push(pr);
      return `https://github.com/owner/app/pull/${opened.length}`;
    },
  };
}

let root: string;
let remotes: string;
let dryRun: string;

/** A diff against the upstream default branch, made in a scratch clone. */
function makeDiff(edit: (repo: string) => void): string {
  const work = path.join(root, `work-${Math.random().toString(36).slice(2)}`);
  sh(root, 'clone', '--quiet', path.join(remotes, 'owner/app.git'), work);
  edit(work);
  sh(work, 'add', '-A');
  return sh(work, 'diff', '--cached', '--binary');
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'publish-test-'));
  remotes = path.join(root, 'remotes');
  const seed = path.join(root, 'seed');
  sh(root, 'init', '--quiet', '-b', 'main', seed);
  writeFileSync(path.join(seed, 'README.md'), '# app\n');
  sh(seed, 'add', '-A');
  sh(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'init');
  sh(root, 'clone', '--quiet', '--bare', seed, path.join(remotes, 'owner/app.git'));
  sh(root, 'clone', '--quiet', '--bare', seed, path.join(remotes, 'bot/app.git'));
  dryRun = path.join(root, 'dry-run');
  execFileSync('mkdir', ['-p', dryRun]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('parsePrMarkdown', () => {
  it('splits the first heading from the body', () => {
    expect(parsePrMarkdown('# Raise 6.6\n\nBody text\n')).toEqual({ title: 'Raise 6.6', body: 'Body text' });
  });

  it('returns null without a heading', () => {
    expect(parsePrMarkdown('no heading')).toBeNull();
  });
});

describe('loadReviewedDryRun', () => {
  it('approves changes whose diff is still there and rejects deleted ones', async () => {
    writeFileSync(path.join(dryRun, 'report.json'), JSON.stringify(report([change('vcs-tier1/foundation', 'foundation'), change('vcs-tier1/6.6-agent-commands')])));
    writeFileSync(path.join(dryRun, 'vcs-tier1_6.6-agent-commands.diff'), 'diff');
    writeFileSync(path.join(dryRun, 'vcs-tier1_6.6-agent-commands.md'), '# Edited title\n\nEdited body\n');
    const reviewed = await loadReviewedDryRun(dryRun);
    expect(reviewed.rejected).toEqual(['vcs-tier1/foundation']);
    expect(reviewed.approved.map((a) => [a.change.branch, a.title, a.body])).toEqual([['vcs-tier1/6.6-agent-commands', 'Edited title', 'Edited body']]);
  });

  it('refuses a folder without report.json', async () => {
    await expect(loadReviewedDryRun(dryRun)).rejects.toThrow(/not a dry-run folder/);
  });
});

describe('publishDryRun', () => {
  async function reviewedWith(diffs: Record<string, string>, shipped: ChangeReport[]) {
    writeFileSync(path.join(dryRun, 'report.json'), JSON.stringify(report(shipped)));
    for (const [name, diff] of Object.entries(diffs)) {
      writeFileSync(path.join(dryRun, `${name}.diff`), diff);
      writeFileSync(path.join(dryRun, `${name}.md`), `# Title ${name}\n\nBody ${name}\n`);
    }
    return loadReviewedDryRun(dryRun);
  }

  it('pushes approved changes to the fork and opens their pull requests', async () => {
    const diff = makeDiff((repo) => writeFileSync(path.join(repo, 'AGENTS.md'), '# Rules\n'));
    const reviewed = await reviewedWith({ 'vcs-tier1_foundation': diff }, [change('vcs-tier1/foundation', 'foundation'), change('vcs-tier1/6.6-agent-commands')]);
    const github = fakeGitHub();
    const result = await publishDryRun(reviewed, { github, githubToken: 'test-token-value', log: () => {}, remoteBase: remotes });

    expect(result.outcome).toBe('fixed');
    expect(github.opened).toEqual([{ title: 'Title vcs-tier1_foundation', head: 'bot:vcs-tier1/foundation', base: 'main', body: 'Body vcs-tier1_foundation' }]);
    expect(result.shipped.map((c) => c.prUrl)).toEqual(['https://github.com/owner/app/pull/1']);
    expect(result.dropped.map((c) => [c.branch, c.gate.reasons[0]])).toEqual([['vcs-tier1/6.6-agent-commands', 'rejected in review']]);
    expect(sh(path.join(remotes, 'bot/app.git'), 'show', 'vcs-tier1/foundation:AGENTS.md')).toBe('# Rules\n');
  });

  it('drops a diff that no longer applies and opens nothing', async () => {
    const diff = makeDiff((repo) => writeFileSync(path.join(repo, 'README.md'), '# changed\n'));
    const upstream = path.join(root, 'upstream-work');
    sh(root, 'clone', '--quiet', path.join(remotes, 'owner/app.git'), upstream);
    writeFileSync(path.join(upstream, 'README.md'), '# moved on\n');
    sh(upstream, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-am', 'move');
    sh(upstream, 'push', '--quiet', 'origin', 'main');

    const reviewed = await reviewedWith({ 'vcs-tier1_6.6-agent-commands': diff }, [change('vcs-tier1/6.6-agent-commands')]);
    const github = fakeGitHub();
    const result = await publishDryRun(reviewed, { github, githubToken: 'test-token-value', log: () => {}, remoteBase: remotes });

    expect(result.outcome).toBe('nothing_shipped');
    expect(github.opened).toEqual([]);
    expect(result.dropped[0]?.gate.reasons[0]).toBe('the diff no longer applies to main');
  });

  it('skips a lead that already has a fixer pull request', async () => {
    const reviewed = await reviewedWith({ 'vcs-tier1_foundation': 'diff' }, [change('vcs-tier1/foundation', 'foundation')]);
    const github = fakeGitHub({ existingPr: true });
    const result = await publishDryRun(reviewed, { github, githubToken: 'test-token-value', log: () => {}, remoteBase: remotes });
    expect(result.outcome).toBe('skipped');
    expect(github.opened).toEqual([]);
  });

  it('pushes to a branch of a private repository the bot can push to', async () => {
    const diff = makeDiff((repo) => writeFileSync(path.join(repo, 'AGENTS.md'), '# Rules\n'));
    const reviewed = await reviewedWith({ 'vcs-tier1_foundation': diff }, [change('vcs-tier1/foundation', 'foundation')]);
    const github = fakeGitHub({ private: true, canPush: true });
    const result = await publishDryRun(reviewed, { github, githubToken: 'test-token-value', log: () => {}, remoteBase: remotes });
    expect(result.outcome).toBe('fixed');
    expect(github.opened[0]?.head).toBe('vcs-tier1/foundation');
    expect(sh(path.join(remotes, 'owner/app.git'), 'show', 'vcs-tier1/foundation:AGENTS.md')).toBe('# Rules\n');
  });
});
