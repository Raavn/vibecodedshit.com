/** What the fixer keeps from a health run: plain data, so the gate and PR body stay pure. */
export interface ParamResult {
  id: string;
  status: 'measured' | 'not_applicable' | 'not_measured' | 'failed';
  reason?: string;
  score?: number;
  raw?: unknown;
  units?: { package: string; group: string; raw: unknown; score: number }[];
}

export interface StepRecord {
  /** `<step>:<cwd>:<n>`, n counting repeats of the same step in the same directory. Stable across scans. */
  key: string;
  step: string;
  cwd: string;
  status: 'ok' | 'failed' | 'timeout';
  /** End of the step's report files, for the agent. Never committed or posted. */
  tail: string;
}

export interface ScanSummary {
  valid: boolean;
  invalidReason?: string;
  health: number | null;
  params: ParamResult[];
  steps: StepRecord[];
  groups: string[];
}
