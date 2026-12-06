import type { ParamResult, ScanSummary } from './scan-types.js';

/** Steps a fix must keep passing. Lint and knip findings are measured by parameters, so they are not gated here. */
export const GATED_STEPS = new Set(['install', 'build', 'typecheck', 'test']);

export interface ScoreChange {
  id: string;
  before: number | null;
  after: number | null;
}

export interface GateResult {
  passed: boolean;
  /** Every rule the candidate broke, in plain words. Empty when it passed. */
  reasons: string[];
  improved: ScoreChange[];
}

const scoreOf = (p: ParamResult | undefined): number | null => (p && p.status === 'measured' && typeof p.score === 'number' ? p.score : null);

/**
 * Whether a fix may ship. The candidate scan must be valid; every gated step that passed in the baseline still passes
 * and no new gated step fails; every target parameter scores strictly higher; no other measured parameter scores
 * lower, and one that stops being measured counts as a drop. With no targets (the foundation change) only the last
 * three rules apply.
 */
export function evaluateGate(baseline: ScanSummary, candidate: ScanSummary, targets: string[]): GateResult {
  const reasons: string[] = [];
  if (!candidate.valid) reasons.push(`the rescan is invalid: ${candidate.invalidReason ?? 'no reason given'}`);

  const before = new Map(baseline.steps.filter((s) => GATED_STEPS.has(s.step)).map((s) => [s.key, s]));
  const after = new Map(candidate.steps.filter((s) => GATED_STEPS.has(s.step)).map((s) => [s.key, s]));
  for (const [key, step] of before) {
    if (step.status !== 'ok') continue;
    const now = after.get(key);
    if (!now) reasons.push(`${step.step} in ${step.cwd} passed before and no longer runs`);
    else if (now.status !== 'ok') reasons.push(`${step.step} in ${step.cwd} passed before and now ${now.status === 'timeout' ? 'times out' : 'fails'}`);
  }
  for (const [key, step] of after) {
    if (!before.has(key) && step.status !== 'ok') reasons.push(`new ${step.step} step in ${step.cwd} ${step.status === 'timeout' ? 'times out' : 'fails'}`);
  }

  const baseParams = new Map(baseline.params.map((p) => [p.id, p]));
  const candParams = new Map(candidate.params.map((p) => [p.id, p]));
  const improved: ScoreChange[] = [];
  for (const id of targets) {
    const b = scoreOf(baseParams.get(id));
    const a = scoreOf(candParams.get(id));
    if (a === null) reasons.push(`${id} is not measured after the fix`);
    else if (a <= (b ?? 0)) reasons.push(`${id} did not improve (${b ?? 'none'} → ${a})`);
    else improved.push({ id, before: b, after: a });
  }

  const targetSet = new Set(targets);
  for (const [id, param] of baseParams) {
    if (targetSet.has(id)) continue;
    const b = scoreOf(param);
    if (b === null) continue;
    const a = scoreOf(candParams.get(id));
    if (a === null) reasons.push(`${id} was measured before and is ${candParams.get(id)?.status ?? 'missing'} now`);
    else if (a < b) reasons.push(`${id} dropped (${b} → ${a})`);
  }

  return { passed: reasons.length === 0, reasons, improved };
}

/** AI-solvable parameters worth a fix: measured below 100, or failed (score 0), in the baseline. Sorted by id. */
export function fixTargets(baseline: ScanSummary, aiSolvable: Set<string>): ParamResult[] {
  return baseline.params
    .filter((p) => aiSolvable.has(p.id) && (p.status === 'measured' || p.status === 'failed') && (p.score ?? 0) < 100)
    .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}
