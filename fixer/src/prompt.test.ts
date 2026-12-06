import { describe, expect, it } from 'vitest';
import { buildFixPrompt, buildFoundationPrompt } from './prompt.js';
import { loadRubrics, parseDimensionFile } from './rubric.js';
import type { ParamResult } from './scan-types.js';

const DIMENSION = `
dimension:
  id: 5
  name: Safety
  question: >
    Can an agent change this code
    without leaking anything?
  agent_relevance: Agents copy what they see.
parameters:
  - id: "5.4"
    key: committed_secrets
    name: Committed secrets
    layer: static
    raw:
      unit: count
      definition: Secrets found in tracked files.
    scoring:
      type: step
      steps: [{ max: 0, score: 100 }, { score: 0 }]
    measure:
      typescript_javascript: gitleaks over tracked files
      python: gitleaks over tracked files too
    not_applicable_when: null
    rationale: A leaked key is a breach.
  - id: "5.2"
    key: lint_errors
    name: Lint errors
    layer: static
    raw:
      unit: errors per kloc
      definition: Lint errors per thousand lines.
    scoring:
      type: linear
      zero_at: 20
    measure:
      typescript_javascript: eslint recommended
    rationale: Lint catches bugs early.
`;

const rubrics = new Map(parseDimensionFile(DIMENSION).map((r) => [r.id, r]));
const baseline = (id: string, units: ParamResult['units'] = []): ParamResult => ({ id, status: 'measured', score: 40, raw: 3, units });

describe('buildFixPrompt', () => {
  it('states the parameter, rubric, measurement and rescan budget', () => {
    const units = Array.from({ length: 12 }, (_, i) => ({ package: `pkg${i}`, group: 'typescript_javascript', raw: i, score: 90 - i }));
    const prompt = buildFixPrompt({ rubric: rubrics.get('5.2')!, baseline: baseline('5.2', units), groups: ['typescript_javascript'], rescanTool: 'mcp__health__rescan', maxRescans: 3 });
    expect(prompt).toContain('health parameter 5.2 "Lint errors"');
    expect(prompt).toContain('Can an agent change this code without leaking anything?');
    expect(prompt).toContain('zero_at: 20');
    expect(prompt).toContain('Score 40 of 100, raw 3.');
    expect(prompt).toContain('mcp__health__rescan');
    expect(prompt).toContain('at most 3 times');
    expect(prompt).toContain('write the failing test first');
    expect(prompt).not.toContain('rotate');
  });

  it('lists only the ten lowest-scoring units, lowest first', () => {
    const units = Array.from({ length: 12 }, (_, i) => ({ package: `pkg${i}`, group: 'g', raw: i, score: 90 - i }));
    const prompt = buildFixPrompt({ rubric: rubrics.get('5.2')!, baseline: baseline('5.2', units), groups: [], rescanTool: 't', maxRescans: 1 });
    expect(prompt.indexOf('pkg11')).toBeLessThan(prompt.indexOf('pkg10'));
    expect(prompt).toContain('pkg2 ');
    expect(prompt).not.toContain('pkg1 ');
    expect(prompt).not.toContain('pkg0 ');
  });

  it('keeps only the measure lines for language groups in scope', () => {
    const prompt = buildFixPrompt({ rubric: rubrics.get('5.4')!, baseline: baseline('5.4'), groups: ['typescript_javascript'], rescanTool: 't', maxRescans: 1 });
    expect(prompt).toContain('- typescript_javascript: gitleaks over tracked files');
    expect(prompt).not.toContain('python:');
  });

  it('adds the secret rules for 5.4: remove from the tree, never use or rotate', () => {
    const prompt = buildFixPrompt({ rubric: rubrics.get('5.4')!, baseline: baseline('5.4'), groups: [], rescanTool: 't', maxRescans: 1 });
    expect(prompt).toContain('Never use, test, print, validate or rotate a secret');
    expect(prompt).toContain('Do not rewrite git history');
  });

  it('never has two blank lines in a row', () => {
    const prompt = buildFixPrompt({ rubric: rubrics.get('5.4')!, baseline: baseline('5.4'), groups: ['none'], rescanTool: 't', maxRescans: 1 });
    expect(prompt).not.toMatch(/\n\n\n/);
  });
});

describe('buildFoundationPrompt', () => {
  it('creates AGENTS.md when the repository has no rules file', () => {
    const prompt = buildFoundationPrompt(null, 'mcp__health__rescan', 2);
    expect(prompt).toContain('Create AGENTS.md');
    expect(prompt).toContain('Red-green TDD');
    expect(prompt).toContain('"Pins current behaviour."');
  });

  it('extends the existing rules file instead', () => {
    const prompt = buildFoundationPrompt('CLAUDE.md', 't', 2);
    expect(prompt).toContain('Add a section to CLAUDE.md');
    expect(prompt).not.toContain('Create AGENTS.md');
  });
});

describe('loadRubrics', () => {
  it('reads every v1.0 parameter with its prose', () => {
    const all = loadRubrics('1.0');
    const secrets = all.get('5.4');
    expect(secrets?.definition).not.toBe('');
    expect(secrets?.dimension.question).not.toBe('');
    expect(all.size).toBeGreaterThan(20);
  });
});
