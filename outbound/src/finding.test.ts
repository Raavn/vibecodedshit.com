import { describe, expect, it } from 'vitest';
import type { RunFile } from '../../health/src/run/schema.js';
import type { ClassifyDep } from './deps.js';
import { BUILD_FAILS_SENTENCE, outreachFinding, runSummary } from './finding.js';

function run(reportOnly: Record<string, unknown>, parameters: RunFile['parameters'] = []): RunFile {
  return {
    schemaVersion: 1,
    valid: true,
    warnings: [],
    methodology: { version: '1.0' },
    mode: 'preview',
    comparable: false,
    asOf: '2026-11-11',
    layers: ['static'],
    repo: { path: '/tmp/secret-path', headCommit: null, treeHash: null },
    tools: { health: '0', node: '0', typescript: '0', git: '0' },
    reportOnly,
    ignoreSet: { healthignoreSha256: null, gitleaksignoreSha256: null, excludedLinesPercent: 0 },
    scope: { logicFiles: 1, logicLines: 1, sourceLines: 1, packages: [] },
    parameters: [{ id: '5.4', status: 'measured', weight: 1, score: 0, raw: { kind: 'number', value: 1 } }, ...parameters],
    dimensions: [{ id: 5, key: 'security', score: 10 }],
    breakdown: { byPackage: {}, byGroup: {} },
    health: { score: 40, displayed: 40, band: 'Fragile' },
  };
}

const prod: ClassifyDep = (name) => (['next', 'lodash', 'axios'].includes(name) ? 'production' : ['vitest', 'tinypool'].includes(name) ? 'dev' : 'unknown');
const finding = (r: RunFile) => {
  const o = outreachFinding(r, prod);
  return 'finding' in o ? o.finding : null;
};
const skipOf = (r: RunFile) => {
  const o = outreachFinding(r, prod);
  return 'skip' in o ? o.skip : null;
};
const advisories = (list: Record<string, unknown>[]) => ({ productionDependencyVulnerabilities: { advisories: list } });

describe('outreachFinding', () => {
  it('ranks a Supabase service_role key first with its file and line', () => {
    const f = finding(
      run({
        secretsInTree: [
          { ruleId: 'generic-api-key', file: 'a.ts', line: 3, supabaseRole: null },
          { ruleId: 'supabase', file: 'src/client.ts', line: 7, supabaseRole: 'service_role' },
        ],
      }),
    );
    expect(f).toMatchObject({ severityRank: 1, findingParam: '5.4', findingFile: 'src/client.ts', findingLine: 7 });
    expect(f?.riskSentence).toContain('Supabase');
  });

  it('ignores a public anon key', () => {
    expect(skipOf(run({ secretsInTree: [{ ruleId: 'supabase', file: 'a.ts', line: 1, supabaseRole: 'anon' }] }))).toBe('no outreach-worthy finding');
  });

  it('ranks another committed secret second', () => {
    const f = finding(run({ secretsInTree: [{ ruleId: 'stripe-access-token', file: '.env', line: 2, supabaseRole: null }] }));
    expect(f).toMatchObject({ severityRank: 2, findingFile: '.env', findingLine: 2 });
  });

  it('ranks a critical advisory in a production dependency third, whatever the 5.1 score', () => {
    const f = finding(
      run(
        advisories([
          { name: 'lodash', version: '4.0.0', severity: 'low' },
          { name: 'axios', version: '1.0.0', severity: 'high' },
          { name: 'next', version: '13.0.0', severity: 'critical' },
        ]),
        [{ id: '5.1', status: 'measured', weight: 1, score: 90 }],
      ),
    );
    expect(f).toMatchObject({ severityRank: 3, findingParam: '5.1', findingFile: null, findingLine: null, findingDetail: 'next 13.0.0' });
    expect(f?.riskSentence).toContain('2 critical or high advisories, the worst in next 13.0.0');
  });

  it('skips a lead whose only high advisories are in dev tooling', () => {
    const r = run(advisories([{ name: 'vitest', version: '1.0.0', severity: 'critical' }, { name: 'tinypool', version: '0.8.1', severity: 'high' }]));
    expect(skipOf(r)).toBe('only dev-only dependency advisories (vitest, tinypool)');
  });

  it('skips moderate and low advisories, even in production', () => {
    expect(skipOf(run(advisories([{ name: 'next', version: '13.0.0', severity: 'moderate' }])))).toBe('only moderate or low dependency advisories');
  });

  it('skips advisories in packages the lockfiles do not place', () => {
    expect(skipOf(run(advisories([{ name: 'cross-spawn', version: '7.0.0', severity: 'high' }])))).toMatch(/not confirmed as production/);
  });

  it('ranks a failing install fourth, from the 6.1 level', () => {
    const f = finding(run({}, [{ id: '6.1', status: 'measured', weight: 1, score: 0, raw: { kind: 'level', level: 'install_fails' } }]));
    expect(f).toMatchObject({ severityRank: 4, findingParam: '6.1', riskSentence: BUILD_FAILS_SENTENCE });
    expect(f?.findingDetail).toContain('Install fails');
  });

  it('skips a lead with only non-business scares', () => {
    expect(skipOf(run({}, [{ id: '1.1', status: 'failed', weight: 1, score: 0 }]))).toBe('no outreach-worthy finding');
  });
});

describe('runSummary', () => {
  it('keeps scores and statuses, not paths', () => {
    const summary = JSON.stringify(runSummary(run({}), 'LOVABLE'));
    expect(summary).not.toContain('secret-path');
    expect(summary).toContain('LOVABLE');
  });
  it('keeps failure reasons, with the clone path made relative', () => {
    const summary = runSummary(
      run({}, [{ id: '6.1', status: 'failed', weight: 25, score: 0, reason: 'install failed in /tmp/secret-path/apps/web' }]),
      'V0',
    );
    const params = summary.parameters as { id: string; reason?: string }[];
    expect(params.find((p) => p.id === '6.1')?.reason).toBe('install failed in apps/web');
    expect(params.find((p) => p.id === '5.4')).not.toHaveProperty('reason');
  });
});
