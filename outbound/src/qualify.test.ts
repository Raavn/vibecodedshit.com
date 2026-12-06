import { describe, expect, it } from 'vitest';
import type { ClassifyDep } from './deps.js';
import { notLiveProduct, osvSeverity, parsePackageDetail, SkipTally, storedFindingSkip, worstSeverity } from './qualify.js';

describe('notLiveProduct', () => {
  const repo = { name: 'a/acme', description: 'Booking for salons', isTemplate: false };
  it('skips free hosting subdomains', () => {
    for (const host of ['a.github.io', 'x.vercel.app', 'x.lovable.app', 'x.netlify.app', 'x.pages.dev', 'x.onrender.com']) {
      expect(notLiveProduct(`https://${host}`, repo)).toBe('no custom-domain homepage');
    }
  });
  it('skips template and boilerplate repos', () => {
    expect(notLiveProduct('https://acme.io', { ...repo, isTemplate: true })).toBe('template or boilerplate repo');
    expect(notLiveProduct('https://acme.io', { ...repo, name: 'a/vite-react-template' })).toBe('template or boilerplate repo');
    expect(notLiveProduct('https://acme.io', { ...repo, name: 'a/saas-starter' })).toBe('template or boilerplate repo');
    expect(notLiveProduct('https://acme.io', { ...repo, description: 'A Next.js boilerplate with auth' })).toBe('template or boilerplate repo');
  });
  it('keeps a custom-domain product, including one whose name has template in the middle', () => {
    expect(notLiveProduct('https://acme.io', repo)).toBeNull();
    expect(notLiveProduct('acme.io', { ...repo, name: 'a/resume-template-builder' })).toBeNull();
  });
});

describe('parsePackageDetail', () => {
  it('reads plain and scoped names', () => {
    expect(parsePackageDetail('tinypool 0.8.1')).toEqual({ name: 'tinypool', version: '0.8.1' });
    expect(parsePackageDetail('@remix-run/router 1.0.0')).toEqual({ name: '@remix-run/router', version: '1.0.0' });
    expect(parsePackageDetail('next')).toEqual({ name: 'next', version: null });
    expect(parsePackageDetail('Production dependency advisories')).toBeNull();
    expect(parsePackageDetail(null)).toBeNull();
  });
});

describe('worstSeverity', () => {
  it('uses the GHSA label, then CVSS, then moderate; withdrawn records do not count', () => {
    expect(worstSeverity([{ database_specific: { severity: 'MODERATE' } }, { database_specific: { severity: 'HIGH' } }])).toBe('high');
    expect(worstSeverity([{ severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }] }])).toBe('critical');
    expect(worstSeverity([{}])).toBe('moderate');
    expect(worstSeverity([{ withdrawn: '2026-01-01', database_specific: { severity: 'CRITICAL' } }])).toBeNull();
  });
  it('osvSeverity sends name and version only, and is null when OSV fails', async () => {
    let body = '';
    const ok = (async (_url: string, init: RequestInit) => {
      body = String(init.body);
      return Response.json({ vulns: [{ database_specific: { severity: 'LOW' } }] });
    }) as unknown as typeof fetch;
    expect(await osvSeverity(ok)('next', '13.0.0')).toBe('low');
    expect(JSON.parse(body)).toEqual({ package: { name: 'next', ecosystem: 'npm' }, version: '13.0.0' });
    expect(await osvSeverity((async () => new Response('', { status: 500 })) as unknown as typeof fetch)('next', '1')).toBeNull();
  });
});

describe('storedFindingSkip', () => {
  const classify: ClassifyDep = (n) => (n === 'next' ? 'production' : n === 'tinypool' ? 'dev' : 'unknown');
  const high = async () => 'high' as const;
  const moderate = async () => 'moderate' as const;
  const lead = (findingParam: string, findingDetail: string | null) => ({ findingParam, findingDetail });
  it('keeps secrets and install or build failures', async () => {
    expect(await storedFindingSkip(lead('5.4', 'Secret committed'), classify, high)).toBeNull();
    expect(await storedFindingSkip(lead('6.1', null), classify, high)).toBeNull();
  });
  it('skips a dev-only or unplaced top advisory', async () => {
    expect(await storedFindingSkip(lead('5.1', 'tinypool 0.8.1'), classify, high)).toBe('only dev-only dependency advisories (tinypool)');
    expect(await storedFindingSkip(lead('5.1', 'cross-spawn 7.0.0'), classify, high)).toMatch(/not confirmed as production/);
  });
  it('keeps a high production advisory, skips a moderate one, keeps when OSV is unreachable', async () => {
    expect(await storedFindingSkip(lead('5.1', 'next 13.0.0'), classify, high)).toBeNull();
    expect(await storedFindingSkip(lead('5.1', 'next 13.0.0'), classify, moderate)).toBe('only moderate or low dependency advisories (next 13.0.0)');
    expect(await storedFindingSkip(lead('5.1', 'next 13.0.0'), classify, async () => null)).toBeNull();
  });
  it('skips other parameters', async () => {
    expect(await storedFindingSkip(lead('1.1', null), classify, high)).toBe('top finding 1.1 is not an outreach finding');
  });
});

describe('SkipTally', () => {
  it('groups reasons without their detail, most frequent first', () => {
    const t = new SkipTally();
    t.add('only dev-only dependency advisories (vitest)');
    t.add('only dev-only dependency advisories (tinypool)');
    t.add('homepage does not load');
    expect(t.total).toBe(3);
    expect(t.lines()).toEqual(['  2  only dev-only dependency advisories', '  1  homepage does not load']);
  });
});
