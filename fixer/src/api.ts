import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** AIMEKO_TOKEN from the environment, else from ~/ServerRoot/.env.agents. Never printed. */
export function loadToken(env: NodeJS.ProcessEnv = process.env, envFile = path.join(os.homedir(), 'ServerRoot', '.env.agents')): string | null {
  if (env.AIMEKO_TOKEN) return env.AIMEKO_TOKEN;
  try {
    for (const line of readFileSync(envFile, 'utf8').split('\n')) {
      const m = /^\s*(?:export\s+)?AIMEKO_TOKEN\s*=\s*(.*?)\s*$/.exec(line);
      if (m?.[1]) return m[1].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch {
    // no env file
  }
  return null;
}

/** A lead row from `GET /api/ai/leads`. Only the fields the fixer reads are typed. */
export interface PaidLead {
  id: string;
  repoFullName: string;
  repoUrl: string;
  owner: string;
  paidAt: string;
  status: string;
}

export async function listPaidLeads(token: string, base: string, fetchImpl: typeof fetch = fetch): Promise<PaidLead[]> {
  const res = await fetchImpl(`${base}/api/ai/leads?limit=500`, { headers: { 'x-ai-token': token } });
  if (!res.ok) throw new Error(`GET /api/ai/leads ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { leads?: Partial<PaidLead>[] };
  return (body.leads ?? []).filter(
    (l): l is PaidLead => typeof l.id === 'string' && typeof l.repoFullName === 'string' && typeof l.paidAt === 'string' && l.paidAt !== '',
  );
}

export interface FixabilityParameter {
  id: string;
  name: string;
  dimension: string;
  aiSolvable: boolean;
  note: string;
}

export async function fetchFixability(token: string, base: string, version: string, fetchImpl: typeof fetch = fetch): Promise<FixabilityParameter[]> {
  const res = await fetchImpl(`${base}/api/ai/methodology/fixability?version=${encodeURIComponent(version)}`, { headers: { 'x-ai-token': token } });
  if (!res.ok) throw new Error(`GET /api/ai/methodology/fixability ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { parameters?: FixabilityParameter[] };
  return body.parameters ?? [];
}

/**
 * Fields `PATCH /api/ai/leads/[id]` accepts today. Its schema is strict, so an unknown field fails the whole request.
 * None of them records a fix, so the fixer's writeback is usually empty; `missingFields` names what it would send.
 */
export const SUPPORTED_PATCH_FIELDS = ['status', 'skipReason', 'hasUsersSignal', 'usersSignals', 'contactEmail', 'contactSource'] as const;

export interface FixWriteback {
  fixStatus: 'FIXED' | 'PARTIAL' | 'NO_FIX';
  fixPrUrls: string[];
  fixedAt: string;
}

export interface SplitPatch {
  send: Record<string, unknown>;
  missingFields: string[];
}

/** Splits the desired writeback into the fields the route accepts and the ones it does not have yet. */
export function splitPatch(desired: Record<string, unknown>): SplitPatch {
  const supported = new Set<string>(SUPPORTED_PATCH_FIELDS);
  const send: Record<string, unknown> = {};
  const missingFields: string[] = [];
  for (const [key, value] of Object.entries(desired)) {
    if (supported.has(key)) send[key] = value;
    else missingFields.push(key);
  }
  return { send, missingFields };
}

/** Sends only the supported fields; skips the request when none are left. */
export async function writeBack(id: string, desired: FixWriteback, token: string, base: string, fetchImpl: typeof fetch = fetch): Promise<SplitPatch> {
  const split = splitPatch({ ...desired });
  if (Object.keys(split.send).length === 0) return split;
  const res = await fetchImpl(`${base}/api/ai/leads/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-ai-token': token },
    body: JSON.stringify(split.send),
  });
  if (!res.ok) throw new Error(`PATCH /api/ai/leads/${id} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return split;
}

/** Telegram message to Peter through the notify route, as `api/track.js` sends it. */
export async function notify(message: string, token: string, base: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(`${base}/api/ai/notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ai-token': token },
    body: JSON.stringify({ message }),
  });
  if (!res.ok) throw new Error(`POST /api/ai/notify ${res.status}`);
}
