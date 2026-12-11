import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { listLeadNames, listLeads, loadToken, patchLead, postLead, RouteMissingError, storedToPayload, type LeadPayload, type StoredLead } from './api.js';

describe('loadToken', () => {
  it('prefers the environment', () => {
    expect(loadToken({ AIMEKO_TOKEN: 'env' }, '/nope')).toBe('env');
  });
  it('reads a quoted value from the env file', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'tok-')), '.env.agents');
    writeFileSync(file, 'OTHER=1\nAIMEKO_TOKEN="from-file"\n');
    expect(loadToken({}, file)).toBe('from-file');
  });
  it('returns null when absent', () => {
    expect(loadToken({}, '/nope')).toBeNull();
  });
});

describe('postLead', () => {
  const lead = { repoFullName: 'a/b' } as LeadPayload;
  it('sends x-ai-token to /api/ai/leads', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    await postLead(lead, 't', 'http://localhost:3000/', (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch);
    expect(seen?.url).toBe('http://localhost:3000/api/ai/leads');
    expect((seen?.init.headers as Record<string, string>)['x-ai-token']).toBe('t');
  });
  it('sends reportHtml in the body', async () => {
    let body = '';
    await postLead({ ...lead, reportHtml: '<html></html>' }, 't', 'http://x', (async (_url: string, init: RequestInit) => {
      body = String(init.body);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch);
    expect(JSON.parse(body).reportHtml).toBe('<html></html>');
  });
  it('throws on a non-2xx answer', async () => {
    await expect(postLead(lead, 't', 'http://x', (async () => new Response('bad', { status: 400 })) as unknown as typeof fetch)).rejects.toThrow('400');
  });
});

describe('listLeadNames', () => {
  it('returns the repo names already queued, sending x-ai-token', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const names = await listLeadNames('t', 'http://x/', (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return Response.json({ leads: [{ repoFullName: 'a/b' }, { repoFullName: 'c/d' }, {}], count: 3 });
    }) as unknown as typeof fetch);
    expect([...names]).toEqual(['a/b', 'c/d']);
    expect(seen?.url).toBe('http://x/api/ai/leads?limit=500');
    expect((seen?.init.headers as Record<string, string>)['x-ai-token']).toBe('t');
  });
  it('throws on a non-2xx answer', async () => {
    await expect(listLeadNames('t', 'http://x', (async () => new Response('no', { status: 401 })) as unknown as typeof fetch)).rejects.toThrow('401');
  });
});

describe('listLeads and patchLead', () => {
  it('lists one status', async () => {
    let url = '';
    const leads = await listLeads('t', 'http://x/', 'NEW', (async (u: string) => {
      url = u;
      return Response.json({ leads: [{ id: '1' }] });
    }) as unknown as typeof fetch);
    expect(url).toBe('http://x/api/ai/leads?limit=500&status=NEW');
    expect(leads).toHaveLength(1);
  });
  it('PATCHes /api/ai/leads/<id> with the token', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    await patchLead('cabc', { status: 'SKIPPED', skipReason: 'r' }, 't', 'http://x', (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return Response.json({ lead: {} });
    }) as unknown as typeof fetch);
    expect(seen?.url).toBe('http://x/api/ai/leads/cabc');
    expect(seen?.init.method).toBe('PATCH');
    expect(JSON.parse(String(seen?.init.body))).toEqual({ status: 'SKIPPED', skipReason: 'r' });
  });
  it('tells a missing PATCH route (405) apart from other errors', async () => {
    await expect(patchLead('c', {}, 't', 'http://x', (async () => new Response('', { status: 405 })) as unknown as typeof fetch)).rejects.toBeInstanceOf(RouteMissingError);
    await expect(patchLead('c', {}, 't', 'http://x', (async () => new Response('bad', { status: 400 })) as unknown as typeof fetch)).rejects.not.toBeInstanceOf(RouteMissingError);
  });
  it('turns a stored lead back into a POST body without id or status', () => {
    const body = storedToPayload({ id: 'c', status: 'NEW', repoFullName: 'a/b', contactEmail: null } as StoredLead);
    expect(body).not.toHaveProperty('id');
    expect(body).not.toHaveProperty('status');
    expect(body.repoFullName).toBe('a/b');
  });
});
