import { buildScares } from '../../health/src/report/scares.js';
import type { RunFile } from '../../health/src/run/schema.js';
import type { ClassifyDep } from './deps.js';

/** 1 is the most severe. Matches the app's `severityRank` (ordered ascending). */
export type SeverityRank = 1 | 2 | 3 | 4;

export interface Finding {
  severityRank: SeverityRank;
  findingParam: string;
  findingFile: string | null;
  findingLine: number | null;
  findingDetail: string | null;
  riskSentence: string;
}

const SEVERITY_ORDER: Record<string, number> = { critical: 4, high: 3, moderate: 2, low: 1 };

const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null) : [];

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null);

const SERVICE_ROLE = /read and change all the data in your Supabase/;
const COMMITTED_SECRET = /use a secret committed in/;
const HISTORY = /still readable in your git history/;

/** Same sentence as the health report's install/build scare. */
export const BUILD_FAILS_SENTENCE = "A clean copy of this code doesn't install or build.";

/** Advisory severities worth an email. Moderate and low ones are not acted on. */
export const OUTREACH_SEVERITIES = ['critical', 'high'];

export type Outreach = { finding: Finding } | { skip: string };

interface Advisory {
  name: string;
  version: string | null;
  severity: string;
}

/** Critical or high advisories in packages the lockfiles confirm ship to production, worst first. */
export function productionAdvisories(run: RunFile, classify: ClassifyDep): { kept: Advisory[]; skip: string | null } {
  const raw = records((run.reportOnly?.productionDependencyVulnerabilities as { advisories?: unknown } | undefined)?.advisories);
  const all: Advisory[] = raw.flatMap((a) => {
    const name = str(a.name);
    return name === null ? [] : [{ name, version: str(a.version), severity: str(a.severity) ?? 'moderate' }];
  });
  const severe = all.filter((a) => OUTREACH_SEVERITIES.includes(a.severity));
  const kept = severe
    .filter((a) => classify(a.name) === 'production')
    .sort((a, b) => (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0));
  if (kept.length > 0 || all.length === 0) return { kept, skip: null };
  if (severe.length === 0) return { kept, skip: 'only moderate or low dependency advisories' };
  const dev = severe.filter((a) => classify(a.name) === 'dev');
  if (dev.length === severe.length) return { kept, skip: `only dev-only dependency advisories (${[...new Set(dev.map((a) => a.name))].slice(0, 3).join(', ')})` };
  return { kept, skip: 'high advisories only in packages not confirmed as production dependencies' };
}

/** The 6.1 level of a full run: `install_fails`, `build_fails` or null. */
function buildFailure(run: RunFile): 'install_fails' | 'build_fails' | null {
  const p = run.parameters.find((x) => x.id === '6.1');
  if (!p || p.status !== 'measured') return null;
  const levels = [...(p.raw?.kind === 'level' ? [p.raw.level] : []), ...(p.units ?? []).flatMap((u) => (u.raw.kind === 'level' ? [u.raw.level] : []))];
  if (levels.includes('install_fails')) return 'install_fails';
  if (levels.includes('build_fails')) return 'build_fails';
  return null;
}

/**
 * The top finding of a scan when it is worth an email, else the reason to skip the lead. In rank order: a committed
 * Supabase service_role key, another committed secret, a critical or high advisory in a production dependency (the
 * lockfiles decide what ships; dev tooling never counts), a secret still in git history, a failing install or build on
 * the default branch. File and line come from the structured run values, never from the scare text. The secret itself is
 * never read: p5-4 does not keep it.
 */
export function outreachFinding(run: RunFile, classify: ClassifyDep): Outreach {
  const scares = buildScares(run);
  const only = run.reportOnly ?? {};
  const tree = records(only.secretsInTree);
  const scare = (re: RegExp): string | undefined => scares.find((s) => re.test(s));

  const serviceRoleScare = scare(SERVICE_ROLE);
  if (serviceRoleScare) {
    const hit = tree.find((f) => f.supabaseRole === 'service_role');
    return {
      finding: {
        severityRank: 1,
        findingParam: '5.4',
        findingFile: str(hit?.file),
        findingLine: num(hit?.line),
        findingDetail: 'Supabase service_role key committed',
        riskSentence: serviceRoleScare,
      },
    };
  }

  const secretScare = scare(COMMITTED_SECRET);
  if (secretScare) {
    const hit = tree.find((f) => f.supabaseRole !== 'service_role' && f.supabaseRole !== 'anon');
    return {
      finding: {
        severityRank: 2,
        findingParam: '5.4',
        findingFile: str(hit?.file),
        findingLine: num(hit?.line),
        findingDetail: str(hit?.ruleId) === null ? 'Secret committed' : `Secret committed (${str(hit?.ruleId)})`,
        riskSentence: secretScare,
      },
    };
  }

  const advisories = productionAdvisories(run, classify);
  const worst = advisories.kept[0];
  if (worst) {
    const n = advisories.kept.length;
    const label = `${worst.name}${worst.version === null ? '' : ` ${worst.version}`}`;
    return {
      finding: {
        severityRank: 3,
        findingParam: '5.1',
        findingFile: null,
        findingLine: null,
        findingDetail: label,
        riskSentence: `Your live app runs on dependencies with publicly known security holes (${n} ${n === 1 ? 'critical or high advisory' : 'critical or high advisories'}, the worst in ${label}).`,
      },
    };
  }

  const historyScare = scare(HISTORY);
  if (historyScare) {
    const inTree = new Set(tree.map((f) => `${str(f.file)}\0${str(f.ruleId)}`));
    const history = records((only.secretsInHistory as { findings?: unknown } | undefined)?.findings);
    const gone = history.find((f) => !inTree.has(`${str(f.file)}\0${str(f.ruleId)}`));
    return {
      finding: {
        severityRank: 4,
        findingParam: '5.4',
        findingFile: str(gone?.file),
        findingLine: num(gone?.line),
        findingDetail: 'Secret removed from the code but still in git history',
        riskSentence: historyScare,
      },
    };
  }

  const failure = buildFailure(run);
  if (failure) {
    return {
      finding: {
        severityRank: 4,
        findingParam: '6.1',
        findingFile: null,
        findingLine: null,
        findingDetail: failure === 'install_fails' ? 'Install fails on a clean copy of the default branch' : 'Build fails on a clean copy of the default branch',
        riskSentence: BUILD_FAILS_SENTENCE,
      },
    };
  }

  return { skip: advisories.skip ?? 'no outreach-worthy finding' };
}

/** What the lead row stores of a run (step 6 aggregate): scores and statuses only, no paths, no repo name. */
export function runSummary(run: RunFile, signal: string): Record<string, unknown> {
  // A reason can quote a path inside the temp clone; keep it relative so no host path is stored.
  const relative = (reason: string): string => reason.split(`${run.repo.path}/`).join('').split(run.repo.path).join('.');
  return {
    signal,
    methodology: run.methodology.version,
    mode: run.mode,
    asOf: run.asOf,
    health: run.health,
    dimensions: run.dimensions,
    parameters: run.parameters.map((p) => ({
      id: p.id,
      status: p.status,
      weight: p.weight,
      ...(p.score === undefined ? {} : { score: p.score }),
      ...(p.reason ? { reason: relative(p.reason) } : {}),
    })),
  };
}
