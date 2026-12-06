import { describe, expect, it } from 'vitest';
import { splitPatch } from './api.js';
import { buildPrBody, GROUPING_JUSTIFICATION, prTitle, type PrBodyInput } from './pr-body.js';

const fix: PrBodyInput = {
  kind: 'fix',
  params: [{ id: '2.3', name: 'Lint errors' }],
  scores: [{ id: '2.3', before: 41.6, after: 88 }],
  health: { before: 52, after: 57.4 },
  summary: 'Fixed unused variables in src/api.\n',
  pinnedTests: [],
  missingWritebackFields: [],
  rotateSecret: false,
};

describe('buildPrBody', () => {
  it('has a before/after table with health, rounded', () => {
    const body = buildPrBody(fix);
    expect(body).toContain('| Parameter | Before | After |');
    expect(body).toContain('| 2.3 Lint errors | 42 | 88 |');
    expect(body).toContain('| Health | 52 | 57 |');
  });

  it('shows a dash for a score that was not measured', () => {
    expect(buildPrBody({ ...fix, scores: [{ id: '2.3', before: null, after: 60 }] })).toContain('| 2.3 Lint errors | – | 60 |');
  });

  it('includes the agent summary, the grouping reason and the no-merge line', () => {
    const body = buildPrBody(fix);
    expect(body).toContain('## What changed\n\nFixed unused variables in src/api.');
    expect(body).toContain(`## Why this grouping\n\n${GROUPING_JUSTIFICATION}`);
    expect(body).toContain('Nothing was merged and no deploy was touched.');
    expect(body).not.toContain('Rotate');
    expect(body).not.toContain('<sub>');
  });

  it('labels each pinned test as pinning current behaviour', () => {
    const body = buildPrBody({ ...fix, kind: 'foundation', params: [], scores: [], pinnedTests: ['src/a.test.ts', 'tests/test_b.py'], rulesFile: 'CLAUDE.md' });
    expect(body).toContain('adds `CLAUDE.md`');
    expect(body).toContain('## Tests: pins current behaviour');
    expect(body).toContain('- `src/a.test.ts` (pins current behaviour)');
    expect(body).toContain('- `tests/test_b.py` (pins current behaviour)');
  });

  it('tells the owner to rotate a removed secret', () => {
    const body = buildPrBody({ ...fix, params: [{ id: '5.4', name: 'Committed secrets' }], scores: [{ id: '5.4', before: 0, after: 100 }], rotateSecret: true });
    expect(body).toContain('## Rotate the secret');
    expect(body).toContain('Rotate it with its provider now; this pull request did not use, test or rotate it.');
  });

  it('names the writeback fields the leads API lacks', () => {
    const body = buildPrBody({ ...fix, missingWritebackFields: ['fixStatus', 'fixPrUrls'] });
    expect(body).toContain('the leads API has no `fixStatus`, `fixPrUrls` field yet');
  });
});

describe('prTitle', () => {
  it('names the parameter for a fix and the purpose for the foundation', () => {
    expect(prTitle(fix)).toBe('Raise 2.3 Lint errors');
    expect(prTitle({ kind: 'foundation', params: [] })).toBe('Add agent rules and tests that pin current behaviour');
  });
});

describe('splitPatch', () => {
  it('sends only fields the route accepts and names the rest', () => {
    expect(splitPatch({ status: 'CONTACTED', fixStatus: 'FIXED', fixPrUrls: [] })).toEqual({ send: { status: 'CONTACTED' }, missingFields: ['fixStatus', 'fixPrUrls'] });
  });
});
