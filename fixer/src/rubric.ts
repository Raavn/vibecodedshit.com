import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

/** `health/methodology/`, next to this package in the repository and in the fixer image. */
export const METHODOLOGY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'health', 'methodology');

/** One parameter's rubric as the dimension YAML states it, prose fields included (health's loader strips them). */
export interface ParameterRubric {
  id: string;
  key: string;
  name: string;
  layer: string;
  dimension: { id: number; name: string; question: string; agentRelevance: string };
  definition: string;
  unit: string;
  scoring: unknown;
  measure: Record<string, string>;
  notApplicableWhen: string | null;
  rationale: string;
}

interface RawDimensionFile {
  dimension: { id: number; name: string; question?: string; agent_relevance?: string };
  parameters: {
    id: string;
    key: string;
    name: string;
    layer: string;
    raw?: { unit?: string; definition?: string };
    scoring: unknown;
    measure?: Record<string, string>;
    not_applicable_when?: string | null;
    rationale?: string;
  }[];
}

const squash = (s: string | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

export function parseDimensionFile(text: string): ParameterRubric[] {
  const file = parse(text) as RawDimensionFile;
  const dimension = {
    id: file.dimension.id,
    name: file.dimension.name,
    question: squash(file.dimension.question),
    agentRelevance: squash(file.dimension.agent_relevance),
  };
  return file.parameters.map((p) => ({
    id: String(p.id),
    key: p.key,
    name: p.name,
    layer: p.layer,
    dimension,
    definition: squash(p.raw?.definition),
    unit: p.raw?.unit ?? '',
    scoring: p.scoring,
    measure: Object.fromEntries(Object.entries(p.measure ?? {}).map(([k, v]) => [k, squash(v)])),
    notApplicableWhen: p.not_applicable_when ? squash(p.not_applicable_when) : null,
    rationale: squash(p.rationale),
  }));
}

export function loadRubrics(version: string, root: string = METHODOLOGY_ROOT): Map<string, ParameterRubric> {
  const dir = path.join(root, `v${version}`, 'dimensions');
  const rubrics = new Map<string, ParameterRubric>();
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.yaml')).sort()) {
    for (const rubric of parseDimensionFile(readFileSync(path.join(dir, name), 'utf8'))) rubrics.set(rubric.id, rubric);
  }
  return rubrics;
}
