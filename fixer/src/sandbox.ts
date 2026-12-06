import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { mkdir, rm, symlink } from 'node:fs/promises';
import { ToolError } from '../../health/src/scope/types.js';
import type { ExecRunner, StepOutcome, StepSpec } from '../../health/src/exec/types.js';

/** Same download caches as health's Docker runner (`exec/docker.ts`), at /cache. */
const CACHE_ENV: Record<string, string> = {
  npm_config_cache: '/cache/npm',
  PNPM_HOME: '/cache/pnpm',
  YARN_GLOBAL_FOLDER: '/cache/yarn',
  BUN_INSTALL_CACHE_DIR: '/cache/bun',
  PIP_CACHE_DIR: '/cache/pip',
  UV_CACHE_DIR: '/cache/uv',
  POETRY_CACHE_DIR: '/cache/poetry',
  PDM_CACHE_DIR: '/cache/pdm',
  PIPENV_CACHE_DIR: '/cache/pipenv',
};

export interface SandboxUser {
  uid: number;
  gid: number;
}

export function resolveUser(name: string): SandboxUser {
  const id = (flag: string): number => {
    const r = spawnSync('id', [flag, name], { encoding: 'utf8' });
    const n = Number(r.stdout.trim());
    if (r.status !== 0 || !Number.isInteger(n)) throw new Error(`sandbox user ${name} does not exist`);
    return n;
  };
  return { uid: id('-u'), gid: id('-g') };
}

/** The only variables a sandboxed process sees: no token, key or cloud credential. */
export function sandboxEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: '/tmp',
    LANG: 'C.UTF-8',
    CI: '1',
  };
}

export function chownTree(dir: string, user: SandboxUser): void {
  const r = spawnSync('chown', ['-R', `${user.uid}:${user.gid}`, dir]);
  if (r.status !== 0) throw new Error(`chown ${dir} failed`);
}

/** `spawn` for health's host tool kit that runs every static tool as the sandbox user. */
export function sandboxSpawn(user: SandboxUser): typeof nodeSpawn {
  return ((command: string, args: readonly string[], options: Parameters<typeof nodeSpawn>[2]) =>
    nodeSpawn(command, args, { ...options, uid: user.uid, gid: user.gid })) as typeof nodeSpawn;
}

async function point(link: string, target: string): Promise<void> {
  await rm(link, { force: true, recursive: false });
  await symlink(target, link);
}

/**
 * Inside the fixer image, where there is no Docker: each step runs as a subprocess of the unprivileged sandbox user,
 * with /work, /out and /cache pointed at the step's directories (health's step argv hard-codes those paths). Steps run
 * one at a time, so one set of links is enough. The environment holds no secret. Network is not cut per step here;
 * see the README for what isolates the job instead.
 */
export function createDirectRunner(user: SandboxUser, cacheDir: string | null): ExecRunner {
  return {
    async runStep(spec: StepSpec): Promise<StepOutcome> {
      await point('/work', spec.workDir);
      await point('/out', spec.outDir);
      const cache = spec.network && cacheDir !== null;
      if (cache) {
        await mkdir(cacheDir, { recursive: true });
        chownTree(cacheDir, user);
        await point('/cache', cacheDir);
      }
      chownTree(spec.workDir, user);
      chownTree(spec.outDir, user);
      const [command, ...args] = spec.argv;
      if (!command) throw new ToolError(`${spec.step} has no command`);
      const started = Date.now();
      return await new Promise<StepOutcome>((resolve, reject) => {
        const child = nodeSpawn(command, args, {
          cwd: spec.cwd === '.' ? '/work' : `/work/${spec.cwd}`,
          env: { ...sandboxEnv(), ...(cache ? CACHE_ENV : {}), ...spec.env },
          uid: user.uid,
          gid: user.gid,
          detached: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        let timedOut = false;
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr = (stderr + chunk.toString('utf8')).slice(-4000);
        });
        const timer = setTimeout(() => {
          timedOut = true;
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL');
          } catch {
            // already gone
          }
        }, spec.timeoutSeconds * 1000);
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(new ToolError(`${spec.step} could not start: ${err.message}`));
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          const durationMs = Date.now() - started;
          if (timedOut) return resolve({ status: 'timeout', exitCode: null, durationMs, outputDir: spec.outDir });
          if (code !== null && [126, 127].includes(code)) {
            const detail = stderr.trim().split('\n').slice(-2).join(' | ');
            return reject(new ToolError(`${spec.step} could not run (exit ${code})${detail ? `: ${detail}` : ''}`));
          }
          resolve({ status: code === 0 ? 'ok' : 'failed', exitCode: code, durationMs, outputDir: spec.outDir });
        });
      });
    },
  };
}
