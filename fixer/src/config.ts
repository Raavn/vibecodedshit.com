import os from 'node:os';
import path from 'node:path';

export const DEFAULT_MODEL = 'claude-sonnet-5-5';
export const DEFAULT_API_BASE = 'https://app.vibecodedshit.com';
export const DEFAULT_NOTIFY_BASE = 'https://x.aimeko.com';
export const BRANCH_PREFIX = 'vcs-tier1/';

export interface FixerConfig {
  model: string;
  /** Agent turns per parameter fix. */
  maxTurnsPerFix: number;
  /** USD the agent may spend on one lead, split over its fixes. */
  maxBudgetUsdPerLead: number;
  /** Full rescans the agent may ask for during one fix. */
  maxRescansPerFix: number;
  apiBase: string;
  notifyBase: string;
  /** `direct` inside the fixer image (Cloud Run), `docker` on a workstation. */
  execMode: 'docker' | 'direct';
  /** Unprivileged user the direct runner drops to. */
  sandboxUser: string;
  methodologyVersion: string;
  dryRunDir: string;
}

function positive(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got ${raw}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): FixerConfig {
  return {
    model: env.FIXER_MODEL?.trim() || DEFAULT_MODEL,
    maxTurnsPerFix: Math.floor(positive(env.FIXER_MAX_TURNS, 40, 'FIXER_MAX_TURNS')),
    maxBudgetUsdPerLead: positive(env.FIXER_MAX_BUDGET_USD, 20, 'FIXER_MAX_BUDGET_USD'),
    maxRescansPerFix: Math.floor(positive(env.FIXER_MAX_RESCANS, 3, 'FIXER_MAX_RESCANS')),
    apiBase: (env.LEADS_API_BASE?.trim() || DEFAULT_API_BASE).replace(/\/$/, ''),
    notifyBase: (env.X_BASE_URL?.trim() || DEFAULT_NOTIFY_BASE).replace(/\/$/, ''),
    execMode: env.FIXER_IN_CONTAINER === '1' ? 'direct' : 'docker',
    sandboxUser: env.FIXER_SANDBOX_USER?.trim() || 'sandbox',
    methodologyVersion: env.FIXER_METHODOLOGY_VERSION?.trim() || '1.0',
    dryRunDir: env.FIXER_DRY_RUN_DIR?.trim() || path.join(os.homedir(), '.cache', 'vcs-fixer', 'dry-run'),
  };
}

/** Secret values that must never reach a commit, a PR body, a log line or a sandboxed step. */
export function secretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  return ['ANTHROPIC_API_KEY', 'GH_TOKEN', 'AIMEKO_TOKEN']
    .map((k) => env[k])
    .filter((v): v is string => typeof v === 'string' && v.length >= 8);
}
