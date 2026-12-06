import { describe, expect, it } from 'vitest';
import { evaluateGate, fixTargets } from './gate.js';
import type { ParamResult, ScanSummary, StepRecord } from './scan-types.js';

const step = (name: string, status: StepRecord['status'] = 'ok', cwd = '.'): StepRecord => ({ key: `${name}:${cwd}:0`, step: name, cwd, status, tail: '' });
const param = (id: string, score: number, status: ParamResult['status'] = 'measured'): ParamResult => ({ id, status, score });

function scan(params: ParamResult[], steps: StepRecord[] = [step('install'), step('build'), step('typecheck'), step('test')]): ScanSummary {
  return { valid: true, health: 50, params, steps, groups: ['typescript_javascript'] };
}

const baseline = scan([param('1.1', 40), param('2.3', 70), param('5.4', 0)]);

describe('evaluateGate', () => {
  it('passes when the target rises and nothing else moves down', () => {
    const result = evaluateGate(baseline, scan([param('1.1', 80), param('2.3', 75), param('5.4', 0)]), ['1.1']);
    expect(result).toEqual({ passed: true, reasons: [], improved: [{ id: '1.1', before: 40, after: 80 }] });
  });

  it('fails when the target does not improve', () => {
    const result = evaluateGate(baseline, scan([param('1.1', 40), param('2.3', 70), param('5.4', 0)]), ['1.1']);
    expect(result.passed).toBe(false);
    expect(result.reasons).toEqual(['1.1 did not improve (40 → 40)']);
  });

  it('fails when another parameter drops', () => {
    const result = evaluateGate(baseline, scan([param('1.1', 80), param('2.3', 69), param('5.4', 0)]), ['1.1']);
    expect(result.reasons).toEqual(['2.3 dropped (70 → 69)']);
  });

  it('counts a parameter that stops being measured as a drop', () => {
    const result = evaluateGate(baseline, scan([param('1.1', 80), { id: '2.3', status: 'not_measured' }, param('5.4', 0)]), ['1.1']);
    expect(result.reasons).toEqual(['2.3 was measured before and is not_measured now']);
  });

  it('fails when a gated step that passed now fails or times out', () => {
    const steps = [step('install'), step('build', 'failed'), step('typecheck', 'timeout'), step('test')];
    const result = evaluateGate(baseline, scan([param('1.1', 80), param('2.3', 70), param('5.4', 0)], steps), ['1.1']);
    expect(result.reasons).toEqual(['build in . passed before and now fails', 'typecheck in . passed before and now times out']);
  });

  it('fails when a gated step that passed no longer runs, or a new one fails', () => {
    const steps = [step('install'), step('build'), step('typecheck'), step('test', 'failed', 'web')];
    const result = evaluateGate(baseline, scan([param('1.1', 80), param('2.3', 70), param('5.4', 0)], steps), ['1.1']);
    expect(result.reasons).toEqual(['test in . passed before and no longer runs', 'new test step in web fails']);
  });

  it('ignores a step that already failed before and ungated steps', () => {
    const before = scan(baseline.params, [step('install'), step('test', 'failed'), step('lint')]);
    const after = scan([param('1.1', 80), param('2.3', 70), param('5.4', 0)], [step('install'), step('test', 'failed'), step('lint', 'failed')]);
    expect(evaluateGate(before, after, ['1.1']).passed).toBe(true);
  });

  it('fails an invalid rescan', () => {
    const after = { ...scan([param('1.1', 80), param('2.3', 70), param('5.4', 0)]), valid: false, invalidReason: 'tool error' };
    expect(evaluateGate(baseline, after, ['1.1']).reasons).toEqual(['the rescan is invalid: tool error']);
  });

  it('with no targets (foundation) checks only steps and drops', () => {
    expect(evaluateGate(baseline, scan([param('1.1', 40), param('2.3', 90), param('5.4', 0)]), [])).toEqual({ passed: true, reasons: [], improved: [] });
  });

  it('treats a failed target in the baseline as 0', () => {
    const before = scan([param('3.1', 0, 'failed')]);
    expect(evaluateGate(before, scan([param('3.1', 60)]), ['3.1']).improved).toEqual([{ id: '3.1', before: null, after: 60 }]);
  });
});

describe('fixTargets', () => {
  it('keeps AI-solvable measured or failed parameters under 100, in numeric order', () => {
    const summary = scan([param('10.1', 50), param('2.1', 100), param('2.10', 30), param('2.2', 0, 'failed'), { id: '3.1', status: 'not_applicable' }, param('9.9', 10)]);
    const ids = fixTargets(summary, new Set(['10.1', '2.1', '2.10', '2.2', '3.1'])).map((p) => p.id);
    expect(ids).toEqual(['2.2', '2.10', '10.1']);
  });
});
