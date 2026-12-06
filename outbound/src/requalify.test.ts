import { describe, expect, it } from 'vitest';
import type { StoredLead } from './api.js';
import type { Gh } from './github.js';
import type { FetchPage } from './homepage.js';
import { requalifyLead } from './requalify.js';

const lead = (extra: Partial<StoredLead> = {}): StoredLead => ({
  id: 'clead000000000000000000000',
  repoFullName: 'a/acme',
  repoUrl: 'https://github.com/a/acme',
  homepage: 'https://acme.io',
  owner: 'a',
  signal: 'LOVABLE',
  lastPushAt: '2026-11-30T00:00:00.000Z',
  health: 40,
  band: 'Fragile',
  severityRank: 3,
  findingParam: '5.1',
  findingDetail: 'next 13.0.0',
  findingFile: null,
  findingLine: null,
  riskSentence: 'x',
  contactEmail: null,
  contactBlog: null,
  contactTwitter: null,
  run: {},
  status: 'NEW',
  ...extra,
});

function gh(repo: Record<string, unknown> = {}): Gh {
  return async (args) => {
    const target = args[args.length - 1] ?? '';
    if (target === 'repos/a/acme') return JSON.stringify({ full_name: 'a/acme', description: 'Salon bookings', is_template: false, archived: false, private: false, ...repo });
    if (target.endsWith('/package.json')) return JSON.stringify({ dependencies: { next: '13' }, devDependencies: { vitest: '1' } });
    if (target === 'users/a') return JSON.stringify({ email: null, blog: null, twitter_username: null });
    throw new Error('404');
  };
}

const home: FetchPage = async (url) =>
  url === 'https://acme.io' ? { url: 'https://acme.io/', status: 200, contentType: 'text/html', text: '<a href="/pricing">Pricing</a><a href="mailto:hi@acme.io">' } : null;
const high = async () => 'high' as const;

describe('requalifyLead', () => {
  it('keeps a live product with a production advisory and adds the users signal and a site email', async () => {
    expect(await requalifyLead(lead(), { gh: gh(), fetchPage: home, severity: high })).toEqual({
      keep: { hasUsersSignal: true, usersSignals: ['pricing'], contactEmail: 'hi@acme.io', contactSource: 'homepage' },
    });
  });
  it('does not overwrite an email the lead already has with a different one', async () => {
    const d = await requalifyLead(lead({ contactEmail: 'owner@acme.io' }), { gh: gh(), fetchPage: home, severity: high });
    expect(d).toEqual({ keep: { hasUsersSignal: true, usersSignals: ['pricing'] } });
  });
  it('skips a dev-only top advisory, a template, a hosted homepage and a dead homepage', async () => {
    const deps = { gh: gh(), fetchPage: home, severity: high };
    expect(await requalifyLead(lead({ findingDetail: 'vitest 1.0.0' }), deps)).toEqual({ skip: 'only dev-only dependency advisories (vitest)' });
    expect(await requalifyLead(lead(), { ...deps, gh: gh({ is_template: true }) })).toEqual({ skip: 'template or boilerplate repo' });
    expect(await requalifyLead(lead({ homepage: 'https://acme.lovable.app' }), deps)).toEqual({ skip: 'no custom-domain homepage' });
    expect(await requalifyLead(lead(), { ...deps, fetchPage: async () => null })).toEqual({ skip: 'homepage does not load' });
  });
});
