import { band, cvss3BaseScore } from '../../health/src/measure/deps/cvss.js';
import type { ClassifyDep } from './deps.js';
import { hasCustomDomain, isTemplateRepo } from './filter.js';
import { OUTREACH_SEVERITIES } from './finding.js';

/**
 * Why a repo is not a live product, or null when it may be one: its homepage sits on a free hosting subdomain
 * (`*.github.io`, `*.vercel.app`, `*.lovable.app`, ...) or the repo is a boilerplate or template.
 */
export function notLiveProduct(homepage: string | null, repo: { name: string; description?: string | null; isTemplate?: boolean }): string | null {
  if (!hasCustomDomain(homepage)) return 'no custom-domain homepage';
  if (isTemplateRepo(repo)) return 'template or boilerplate repo';
  return null;
}

/** `@scope/pkg 1.2.3` -> name and version, as `outreachFinding` writes `findingDetail` for 5.1. */
export function parsePackageDetail(detail: string | null): { name: string; version: string | null } | null {
  const m = /^(@?[^\s@]+(?:\/[^\s@]+)?)(?:\s+(\S+))?$/.exec((detail ?? '').trim());
  return m?.[1] ? { name: m[1], version: m[2] ?? null } : null;
}

export type Severity = 'critical' | 'high' | 'moderate' | 'low';
export type OsvSeverity = (name: string, version: string) => Promise<Severity | null>;

const LABELS: Record<string, Severity> = { CRITICAL: 'critical', HIGH: 'high', MODERATE: 'moderate', MEDIUM: 'moderate', LOW: 'low' };
const ORDER: Severity[] = ['low', 'moderate', 'high', 'critical'];

interface OsvVuln {
  withdrawn?: string;
  severity?: { type?: string; score?: string }[];
  database_specific?: { severity?: string };
}

/** Worst severity of the OSV records: GHSA label, then CVSS v3 band, then moderate (methodology 5.1 order). */
export function worstSeverity(vulns: OsvVuln[]): Severity | null {
  const live = vulns.filter((v) => !v.withdrawn);
  if (live.length === 0) return null;
  const each = live.map((v): Severity => {
    const label = LABELS[(v.database_specific?.severity ?? '').toUpperCase()];
    if (label) return label;
    const scores = (v.severity ?? []).flatMap((s) => (s.type === 'CVSS_V3' && s.score?.startsWith('CVSS:3.') ? [cvss3BaseScore(s.score)] : []));
    const bands = scores.filter((s): s is number => s !== undefined).map((s) => band(s)).filter((b): b is Severity => ORDER.includes(b as Severity));
    return bands.sort((a, b) => ORDER.indexOf(b) - ORDER.indexOf(a))[0] ?? 'moderate';
  });
  return each.sort((a, b) => ORDER.indexOf(b) - ORDER.indexOf(a))[0] ?? null;
}

/** Asks the public OSV API (package name and version only) for the worst advisory severity of one npm package version. */
export function osvSeverity(fetchImpl: typeof fetch = fetch): OsvSeverity {
  return async (name, version) => {
    try {
      const res = await fetchImpl('https://api.osv.dev/v1/query', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ package: { name, ecosystem: 'npm' }, version }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return null;
      return worstSeverity(((await res.json()) as { vulns?: OsvVuln[] }).vulns ?? []);
    } catch {
      return null;
    }
  };
}

/**
 * Re-applies the outreach rule to a stored lead, which keeps only its top finding: the worst advisory's name and version
 * for 5.1. Returns the skip reason, or null to keep it. A 5.4 secret and a 6.1 install or build failure are kept; a 5.1
 * advisory is kept only in a production dependency at critical or high. When OSV cannot be reached the lead is kept.
 */
export async function storedFindingSkip(
  lead: { findingParam: string; findingDetail: string | null },
  classify: ClassifyDep,
  severity: OsvSeverity,
): Promise<string | null> {
  if (lead.findingParam === '5.4' || lead.findingParam === '6.1') return null;
  if (lead.findingParam !== '5.1') return `top finding ${lead.findingParam} is not an outreach finding`;
  const pkg = parsePackageDetail(lead.findingDetail);
  if (!pkg) return 'dependency finding without a package name';
  const kind = classify(pkg.name);
  if (kind === 'dev') return `only dev-only dependency advisories (${pkg.name})`;
  if (kind === 'unknown') return `high advisories only in packages not confirmed as production dependencies (${pkg.name})`;
  if (pkg.version === null) return null;
  const worst = await severity(pkg.name, pkg.version);
  if (worst !== null && !OUTREACH_SEVERITIES.includes(worst)) return `only moderate or low dependency advisories (${pkg.name} ${pkg.version})`;
  return null;
}

/** Counts skip reasons for the run summary; the detail in parentheses is dropped so like reasons group. */
export class SkipTally {
  private counts = new Map<string, number>();

  add(reason: string): void {
    const key = reason.replace(/\s*\(.*\)$/, '');
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }

  get total(): number {
    return [...this.counts.values()].reduce((a, b) => a + b, 0);
  }

  lines(): string[] {
    return [...this.counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([reason, n]) => `  ${n}  ${reason}`);
  }
}
