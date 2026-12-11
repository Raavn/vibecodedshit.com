import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Candidate } from './github.js';
import type { Finding } from './finding.js';
import type { Contact, UsersSignal } from './homepage.js';

export const DEFAULT_API_BASE = 'https://app.vibecodedshit.com';

export interface LeadPayload extends Finding, Contact {
  repoFullName: string;
  repoUrl: string;
  homepage: string;
  owner: string;
  signal: Candidate['signal'];
  lastPushAt: string;
  health: number;
  band: string;
  /** A login or signup link, a pricing page or payments on the live homepage. */
  hasUsersSignal: boolean;
  usersSignals: UsersSignal[];
  run: Record<string, unknown>;
  /** Self-contained HTML scan report; the app stores it on the lead for the admin view. */
  reportHtml?: string;
}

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

/** Upserts one lead through the app's AI API. Re-posting a repo updates the finding and never resets its status. */
export async function postLead(lead: LeadPayload | ReturnType<typeof storedToPayload>, token: string, base: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(`${base.replace(/\/$/, '')}/api/ai/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ai-token': token },
    body: JSON.stringify(lead),
  });
  if (!res.ok) throw new Error(`POST /api/ai/leads ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

/** Repo full names already in the lead queue (any status), so the finder never scans a repo twice. */
export async function listLeadNames(token: string, base: string, fetchImpl: typeof fetch = fetch): Promise<Set<string>> {
  const res = await fetchImpl(`${base.replace(/\/$/, '')}/api/ai/leads?limit=500`, { headers: { 'x-ai-token': token } });
  if (!res.ok) throw new Error(`GET /api/ai/leads ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { leads?: { repoFullName?: unknown }[] };
  return new Set((body.leads ?? []).map((l) => l.repoFullName).filter((n): n is string => typeof n === 'string'));
}

const leadsUrl = (base: string): string => `${base.replace(/\/$/, '')}/api/ai/leads`;

export const LEAD_STATUSES = ['NEW', 'CONTACTED', 'SKIPPED', 'REPLIED'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

/** A lead row as `GET /api/ai/leads` returns it. Only the fields the requalify pass reads are typed. */
export interface StoredLead {
  id: string;
  repoFullName: string;
  repoUrl: string;
  homepage: string;
  owner: string;
  signal: Candidate['signal'];
  lastPushAt: string;
  health: number;
  band: string;
  severityRank: number;
  findingParam: string;
  findingFile: string | null;
  findingLine: number | null;
  findingDetail: string | null;
  riskSentence: string;
  contactEmail: string | null;
  contactBlog: string | null;
  contactTwitter: string | null;
  run: Record<string, unknown>;
  status: LeadStatus;
}

/** Leads in the queue, optionally of one status. */
export async function listLeads(token: string, base: string, status?: LeadStatus, fetchImpl: typeof fetch = fetch): Promise<StoredLead[]> {
  const res = await fetchImpl(`${leadsUrl(base)}?limit=500${status ? `&status=${status}` : ''}`, { headers: { 'x-ai-token': token } });
  if (!res.ok) throw new Error(`GET /api/ai/leads ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { leads?: StoredLead[] };
  return body.leads ?? [];
}

/** What the requalify pass changes on a lead. A skip sets `status: 'SKIPPED'` with its reason; nothing is deleted. */
export interface LeadPatch {
  status?: 'SKIPPED';
  skipReason?: string;
  hasUsersSignal?: boolean;
  usersSignals?: UsersSignal[];
  contactEmail?: string;
  contactSource?: string;
}

export class RouteMissingError extends Error {}

/** `PATCH /api/ai/leads/<id>`. Throws `RouteMissingError` on 405: the `[id]` route exists (DELETE) but has no PATCH yet. */
export async function patchLead(id: string, patch: LeadPatch, token: string, base: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(`${leadsUrl(base)}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-ai-token': token },
    body: JSON.stringify(patch),
  });
  if (res.status === 405) {
    throw new RouteMissingError(`PATCH /api/ai/leads/${id} is not available (${res.status})`);
  }
  if (!res.ok) throw new Error(`PATCH /api/ai/leads/${id} ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

/** The POST body that re-upserts a stored lead unchanged, so contact fields can be updated through the existing route. */
export function storedToPayload(lead: StoredLead): Omit<LeadPayload, 'hasUsersSignal' | 'usersSignals' | 'contactSource'> {
  return {
    repoFullName: lead.repoFullName,
    repoUrl: lead.repoUrl,
    homepage: lead.homepage,
    owner: lead.owner,
    signal: lead.signal,
    lastPushAt: lead.lastPushAt,
    health: lead.health,
    band: lead.band,
    severityRank: lead.severityRank as Finding['severityRank'],
    findingParam: lead.findingParam,
    findingFile: lead.findingFile,
    findingLine: lead.findingLine,
    findingDetail: lead.findingDetail,
    riskSentence: lead.riskSentence,
    contactEmail: lead.contactEmail,
    contactBlog: lead.contactBlog,
    contactTwitter: lead.contactTwitter,
    run: lead.run,
  };
}
