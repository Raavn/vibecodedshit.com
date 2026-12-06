import { stringify } from 'yaml';
import type { ParameterRubric } from './rubric.js';
import type { ParamResult } from './scan-types.js';

/** Parameters whose fix removes something sensitive from the tree; the owner must act outside the repository. */
export const SECRET_PARAMETER = '5.4';

export interface FixPromptInput {
  rubric: ParameterRubric;
  baseline: ParamResult;
  /** Language groups in scope, e.g. `typescript_javascript`. */
  groups: string[];
  rescanTool: string;
  maxRescans: number;
}

const MAX_UNITS = 10;

function worstUnits(baseline: ParamResult): string {
  const units = [...(baseline.units ?? [])].sort((a, b) => a.score - b.score).slice(0, MAX_UNITS);
  if (units.length === 0) return 'none listed';
  return units.map((u) => `- ${u.package} (${u.group}): score ${u.score}, raw ${JSON.stringify(u.raw)}`).join('\n');
}

const COMMON_RULES = [
  'Work only inside the current directory, which is a clone of the repository.',
  'Change only what this parameter needs. Do not refactor, reformat or rename unrelated code.',
  'Keep install, build, typecheck and the existing tests passing. Do not delete, skip or weaken an existing test.',
  'Do not change how the score is measured: no new entries in .healthignore or .gitleaksignore, no ts-ignore or eslint-disable comments, no lowered thresholds, no excluded files.',
  'Do not touch deploy configuration, CI deploy jobs, hosting settings, environment files or anything that runs in production.',
  'Do not add a dependency unless the rubric below requires one.',
  'Where you change behaviour, write the failing test first, then the code that makes it pass.',
  'You have no shell and no network. You cannot run code yourself.',
];

const SECRET_RULES = [
  'This parameter is about secrets committed to the tree. Remove each secret value from the files and read it from an environment variable instead, documented in the env example file with a placeholder value.',
  'Never use, test, print, validate or rotate a secret. Never copy a secret value into any file, test, comment or message.',
  'Do not rewrite git history. The owner rotates the secret; the pull request tells them to.',
];

/** The bounded instruction for one parameter fix. Pure, so it is unit-tested. */
export function buildFixPrompt(input: FixPromptInput): string {
  const { rubric, baseline, groups } = input;
  const measure = Object.entries(rubric.measure)
    .filter(([group]) => groups.length === 0 || groups.includes(group))
    .map(([group, text]) => `- ${group}: ${text}`)
    .join('\n');
  const rules = [...COMMON_RULES, ...(rubric.id === SECRET_PARAMETER ? SECRET_RULES : [])];
  return [
    `Raise the score of health parameter ${rubric.id} "${rubric.name}" in this repository.`,
    '',
    `Dimension ${rubric.dimension.id} "${rubric.dimension.name}": ${rubric.dimension.question}`,
    `Why it matters for coding agents: ${rubric.dimension.agentRelevance}`,
    '',
    '## Rubric',
    `Raw value (${rubric.unit}): ${rubric.definition}`,
    'Scoring:',
    stringify(rubric.scoring).trim(),
    measure ? `How it is measured:\n${measure}` : '',
    rubric.notApplicableWhen ? `Not applicable when: ${rubric.notApplicableWhen}` : '',
    `Rationale: ${rubric.rationale}`,
    '',
    '## Current measurement',
    `Score ${baseline.score ?? 'none'} of 100, raw ${JSON.stringify(baseline.raw ?? null)}.`,
    'Lowest-scoring units:',
    worstUnits(baseline),
    '',
    '## Rules',
    ...rules.map((r) => `- ${r}`),
    '',
    '## Checking your work',
    `Call the ${input.rescanTool} tool to run the full health scan on your changes: install, build, typecheck, tests and every parameter. It returns this parameter's new score, any other parameter that dropped, and the output of failing steps. You may call it at most ${input.maxRescans} times, so make your change first.`,
    'Stop when the score is up and nothing else dropped, or when you cannot raise it without breaking a rule.',
    'End with at most five lines describing what you changed and why, for the pull request.',
  ]
    .filter((line, i, all) => !(line === '' && all[i - 1] === ''))
    .join('\n');
}

/** The instruction for the foundation change: an agent rules file and tests that pin today's behaviour. */
export function buildFoundationPrompt(existingRulesFile: string | null, rescanTool: string, maxRescans: number): string {
  const target = existingRulesFile ?? 'AGENTS.md';
  return [
    existingRulesFile
      ? `Add a section to ${existingRulesFile}, the repository's existing agent rules file, with the rules below. Keep everything already in it.`
      : 'Create AGENTS.md at the repository root with the rules below, written for coding agents working in this repository.',
    '',
    `## Rules every future change follows (write these into ${target}, adapted to this repository's commands)`,
    '- Red-green TDD: write a failing test for the behaviour first, run it and see it fail, then write the code that makes it pass.',
    '- Keep install, build, typecheck, lint and tests passing on every change. Name the exact commands from package.json or pyproject.toml.',
    '- Never skip, delete or weaken a test to make a change pass.',
    '- Never commit secrets; read them from environment variables documented in the env example file.',
    '- Keep changes small and scoped to one concern.',
    '',
    '## Pinned tests',
    'Then add tests that pin the current behaviour of the most important logic that has no test today: pure functions, parsers, request handlers that need no external service.',
    '- Assert what the code does now, even where it looks wrong. Do not change any non-test file to make a pinned test pass.',
    '- Use the test framework the repository already uses; if it has none, add the standard one for its language and a test script.',
    '- Start each pinned test file with a comment: "Pins current behaviour."',
    '- No network, no database, no browser, no secrets in tests.',
    '',
    '## Checking your work',
    `Call the ${rescanTool} tool to run the full health scan, at most ${maxRescans} times. Every pinned test must pass and no parameter may drop.`,
    'You have no shell and no network. Work only inside the current directory.',
    'End with at most five lines describing what you added, for the pull request.',
  ].join('\n');
}
