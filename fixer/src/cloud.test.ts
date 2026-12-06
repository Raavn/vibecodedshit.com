import { describe, expect, it } from 'vitest';
import { acquireLock } from './cloud.js';

type Route = (url: string, init?: RequestInit) => Response;

function fakeFetch(route: Route): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const impl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url.startsWith('http://metadata')) return Promise.resolve(Response.json({ access_token: 't' }));
    return Promise.resolve(route(url, init));
  };
  return { fetch: impl as typeof fetch, calls };
}

const env = { FIXER_LOCK_BUCKET: 'b', FIXER_LOCK_STALE_HOURS: '1' };
const NOW = Date.parse('2026-12-06T12:00:00Z');

describe('acquireLock', () => {
  it('takes no lock without a bucket', async () => {
    expect(await acquireLock({}, fakeFetch(() => new Response()).fetch)).toBeNull();
  });

  it('takes the lock and releases it by generation', async () => {
    const f = fakeFetch((url, init) => (init?.method === 'POST' ? Response.json({ generation: '7' }) : new Response(null, { status: 204 })));
    const lock = await acquireLock(env, f.fetch, () => NOW);
    expect(lock).not.toBeNull();
    expect(lock).not.toBe('held');
    if (lock && lock !== 'held') await lock.release();
    expect(f.calls.at(-1)).toBe('DELETE https://storage.googleapis.com/storage/v1/b/b/o/fixer.lock?ifGenerationMatch=7');
  });

  it('reports held when a fresh lock exists', async () => {
    const f = fakeFetch((url, init) =>
      init?.method === 'POST' ? new Response(null, { status: 412 }) : Response.json({ generation: '3', timeCreated: '2026-12-06T11:30:00Z' }),
    );
    expect(await acquireLock(env, f.fetch, () => NOW)).toBe('held');
  });

  it('breaks a stale lock and takes it', async () => {
    let posts = 0;
    const f = fakeFetch((url, init) => {
      if (init?.method === 'POST') return ++posts === 1 ? new Response(null, { status: 412 }) : Response.json({ generation: '9' });
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      return Response.json({ generation: '3', timeCreated: '2026-12-06T10:00:00Z' });
    });
    const lock = await acquireLock(env, f.fetch, () => NOW);
    expect(lock).not.toBe('held');
    expect(f.calls).toContain('DELETE https://storage.googleapis.com/storage/v1/b/b/o/fixer.lock?ifGenerationMatch=3');
  });
});
