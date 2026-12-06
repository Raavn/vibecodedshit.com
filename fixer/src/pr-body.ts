import type { ScoreChange } from './gate.js';

export interface PrParam {
  id: string;
  name: string;
}

export interface PrBodyInput {
  kind: 'fix' | 'foundation';
  params: PrParam[];
  scores: ScoreChange[];
  health: { before: number | null; after: number | null };
  /** The agent's closing lines. */
  summary: string;
  /** Test files that pin current behaviour (foundation only). */
  pinnedTests: string[];
  /** The rules file the foundation change wrote or extended. */
  rulesFile?: string;
  /** Fields the leads API lacks, so the run could not record this PR there. */
  missingWritebackFields: string[];
  /** 5.4: a secret was removed from the tree and must be rotated by the owner. */
  rotateSecret: boolean;
}

export const GROUPING_JUSTIFICATION =
  'One pull request per health parameter, plus one foundation pull request for the agent rules file and the pinned tests. ' +
  'Each one changes one thing, so you can review, merge or close it on its own, and a reverted fix never takes another with it. ' +
  'Every fix was built and checked against your default branch alone, so they do not depend on each other or on the foundation pull request.';

const fmt = (n: number | null): string => (n === null ? '–' : String(Math.round(n)));

/** The pull request description. Pure, so it is unit-tested. */
export function buildPrBody(input: PrBodyInput): string {
  const lines: string[] = [];
  if (input.kind === 'foundation') {
    lines.push(
      `This pull request adds \`${input.rulesFile ?? 'AGENTS.md'}\` with the rules every future change follows (red-green TDD, keep install, build, typecheck and tests passing) and backfills tests that pin current behaviour.`,
    );
  } else {
    lines.push(`This pull request raises ${input.params.map((p) => `${p.id} ${p.name}`).join(', ')}.`);
  }
  lines.push('', '## Scores', '', '| Parameter | Before | After |', '| --- | --- | --- |');
  for (const s of input.scores) {
    const name = input.params.find((p) => p.id === s.id)?.name ?? '';
    lines.push(`| ${s.id} ${name} | ${fmt(s.before)} | ${fmt(s.after)} |`);
  }
  lines.push(`| Health | ${fmt(input.health.before)} | ${fmt(input.health.after)} |`);
  lines.push('', 'Scores come from a full scan of your default branch and of this branch: install, build, typecheck, tests and every parameter. This change shipped only because install, build, typecheck and the tests still pass and no other parameter dropped.');

  if (input.summary.trim()) lines.push('', '## What changed', '', input.summary.trim());

  if (input.pinnedTests.length > 0) {
    lines.push('', '## Tests: pins current behaviour', '', 'These tests pin current behaviour. They assert what the code does today, not what it should do, so a later change that alters behaviour fails loudly. Where one pins a bug, fix the bug and the test together.', '');
    for (const file of input.pinnedTests) lines.push(`- \`${file}\` (pins current behaviour)`);
  }

  if (input.rotateSecret) {
    lines.push('', '## Rotate the secret', '', 'This change removes a secret from the files and reads it from an environment variable instead. The value is still in your git history and was public while it was committed. Rotate it with its provider now; this pull request did not use, test or rotate it.');
  }

  lines.push('', '## Why this grouping', '', GROUPING_JUSTIFICATION);
  lines.push('', 'Nothing was merged and no deploy was touched. Merge when you are happy with it.');

  if (input.missingWritebackFields.length > 0) {
    lines.push('', `<sub>Not recorded on the order: the leads API has no ${input.missingWritebackFields.map((f) => `\`${f}\``).join(', ')} field yet.</sub>`);
  }
  return lines.join('\n');
}

export function prTitle(input: Pick<PrBodyInput, 'kind' | 'params'>): string {
  if (input.kind === 'foundation') return 'Add agent rules and tests that pin current behaviour';
  return `Raise ${input.params.map((p) => `${p.id} ${p.name}`).join(', ')}`;
}
