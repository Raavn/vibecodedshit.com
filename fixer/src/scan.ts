import { execFile } from 'node:child_process';
import { readdir, readFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createDockerRunner } from '../../health/src/exec/docker.js';
import type { ExecRunner } from '../../health/src/exec/types.js';
import { loadMethodology, type Methodology } from '../../health/src/methodology/load.js';
import { runScan } from '../../health/src/run/scan.js';
import type { RunFile } from '../../health/src/run/schema.js';
import { createImageToolKit } from '../../health/src/tools/image.js';
import { createToolKit } from '../../health/src/tools/kit.js';
import type { FixerConfig } from './config.js';
import { chownTree, createDirectRunner, resolveUser, sandboxEnv, sandboxSpawn } from './sandbox.js';
import type { ParamResult, ScanSummary, StepRecord } from './scan-types.js';

const execFileAsync = promisify(execFile);

/** git that never runs a hook or a filesystem monitor from the repository. */
export async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', ...env },
    timeout: 600_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/** Separate from health's own cache and outbound's, so a fix run never shares downloads with them. */
function fixerPackageCache(): string {
  return process.env.HEALTH_PACKAGE_CACHE?.trim() || path.join(homedir(), '.cache', 'health', 'fixer-packages');
}

const TAIL_BYTES = 3000;

async function tailOf(dir: string): Promise<string> {
  const parts: string[] = [];
  try {
    for (const name of (await readdir(dir)).sort()) {
      const file = path.join(dir, name);
      if (!(await stat(file)).isFile()) continue;
      const text = await readFile(file, 'utf8');
      parts.push(`--- ${name}\n${text.slice(-TAIL_BYTES)}`);
    }
  } catch {
    // no output
  }
  return parts.join('\n').slice(-TAIL_BYTES * 2);
}

/** Wraps a runner and keeps each step's outcome and the end of its reports, keyed so two scans line up. */
export function recordingRunner(inner: ExecRunner, into: StepRecord[]): ExecRunner {
  const seen = new Map<string, number>();
  return {
    async runStep(spec) {
      const outcome = await inner.runStep(spec);
      const base = `${spec.step}:${spec.cwd}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      into.push({ key: `${base}:${n}`, step: spec.step, cwd: spec.cwd, status: outcome.status, tail: outcome.status === 'ok' ? '' : await tailOf(outcome.outputDir) });
      return outcome;
    },
  };
}

export function summarize(run: RunFile, steps: StepRecord[]): ScanSummary {
  const params: ParamResult[] = run.parameters.map((p) => ({
    id: p.id,
    status: p.status,
    ...(p.reason === undefined ? {} : { reason: p.reason }),
    ...(p.score === undefined ? {} : { score: p.score }),
    ...(p.raw === undefined ? {} : { raw: p.raw }),
    ...(p.units ? { units: p.units.map((u) => ({ package: u.package, group: u.group, raw: u.raw, score: u.score })) } : {}),
  }));
  const groups = [...new Set(params.flatMap((p) => (p.units ?? []).map((u) => u.group)))].sort();
  return {
    valid: run.valid,
    ...(run.invalidReason === undefined ? {} : { invalidReason: run.invalidReason }),
    health: run.health?.score ?? null,
    params,
    steps,
    groups,
  };
}

export interface Scanner {
  /** A full scan of `commit`, on a fresh local clone: health memoizes per repository path, so a path is never scanned twice. */
  scan(repoPath: string, commit: string): Promise<ScanSummary>;
}

export function createScanner(config: FixerConfig, methodology: Methodology = loadMethodology(config.methodologyVersion)): Scanner {
  const user = config.execMode === 'direct' ? resolveUser(config.sandboxUser) : null;
  return {
    async scan(repoPath, commit) {
      const dir = await mkdtemp(path.join(tmpdir(), 'fixer-scan-'));
      const snap = path.join(dir, 'repo');
      try {
        await git(dir, ['clone', '--quiet', '--no-hardlinks', repoPath, snap]);
        await git(snap, ['checkout', '--quiet', '--detach', commit]);
        const steps: StepRecord[] = [];
        let base: ExecRunner;
        let tools;
        if (user) {
          chownTree(dir, user);
          base = createDirectRunner(user, fixerPackageCache());
          tools = createToolKit({ spawn: sandboxSpawn(user), env: sandboxEnv() });
        } else {
          base = createDockerRunner(methodology.execution.runner, undefined, fixerPackageCache());
          tools = createImageToolKit({ runner: methodology.execution.runner, repoPath: snap });
        }
        const run = await runScan(
          {
            repoPath: snap,
            methodologyVersion: config.methodologyVersion,
            mode: 'full',
            asOf: new Date().toISOString(),
            tools,
            execRunner: recordingRunner(base, steps),
            ...(user ? { imageDigest: process.env.FIXER_IMAGE_DIGEST?.trim() || 'fixer-image' } : {}),
          },
          methodology,
        );
        return summarize(run, steps);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
