import type { Gh } from './github.js';

/**
 * Whether an npm package ships in the live app. `unknown` means the lockfiles could not tell, and such a package never
 * makes a lead: an advisory in a test runner or a build tool is not something a founder acts on.
 */
export type DepClass = 'production' | 'dev' | 'unknown';
export type ClassifyDep = (name: string) => DepClass;

type Json = Record<string, unknown>;

const obj = (value: unknown): Json | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null);
const keys = (value: unknown): string[] => Object.keys(obj(value) ?? {});

function parse(text: string): Json | null {
  try {
    return obj(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Direct dependencies of the root package.json: `dependencies` (and optional/peer) ship, `devDependencies` only do not. */
export function classifierFromManifest(packageJson: string): ClassifyDep | null {
  const pkg = parse(packageJson);
  if (!pkg) return null;
  const prod = new Set([...keys(pkg.dependencies), ...keys(pkg.optionalDependencies), ...keys(pkg.peerDependencies)]);
  const dev = new Set(keys(pkg.devDependencies));
  return (name) => (prod.has(name) ? 'production' : dev.has(name) ? 'dev' : 'unknown');
}

/**
 * npm's package-lock.json (v1 to v3). npm marks a package `dev: true` when only devDependencies reach it, so a name is
 * dev only when every copy of it in the lockfile carries that mark.
 */
export function classifierFromPackageLock(text: string): ClassifyDep | null {
  const lock = parse(text);
  if (!lock) return null;
  const seen = new Map<string, boolean>(); // name -> some copy ships
  const note = (name: string, entry: Json): void => {
    const ships = entry.dev !== true;
    seen.set(name, (seen.get(name) ?? false) || ships);
  };
  const packages = obj(lock.packages);
  if (packages) {
    for (const [key, value] of Object.entries(packages)) {
      const entry = obj(value);
      const at = key.lastIndexOf('node_modules/');
      if (!entry || at === -1) continue;
      note(key.slice(at + 'node_modules/'.length), entry);
    }
  } else {
    const walk = (deps: unknown): void => {
      for (const [name, value] of Object.entries(obj(deps) ?? {})) {
        const entry = obj(value);
        if (!entry) continue;
        note(name, entry);
        walk(entry.dependencies);
      }
    };
    walk(lock.dependencies);
  }
  if (seen.size === 0) return null;
  return (name) => {
    const ships = seen.get(name);
    return ships === undefined ? 'unknown' : ships ? 'production' : 'dev';
  };
}

/** Bun's text lockfile is JSON with trailing commas. */
function parseJsonc(text: string): Json | null {
  return parse(text.replace(/,(\s*[}\]])/g, '$1'));
}

/** `@scope/name@1.2.3` -> `@scope/name`. */
const identName = (ident: string): string => {
  const at = ident.lastIndexOf('@');
  return at > 0 ? ident.slice(0, at) : ident;
};

/**
 * bun.lock has no dev marks, so walk the graph from the workspaces' production dependencies. A package the walk never
 * reaches is installed only for development.
 */
export function classifierFromBunLock(text: string): ClassifyDep | null {
  const lock = parseJsonc(text);
  const packages = obj(lock?.packages);
  if (!lock || !packages) return null;
  const roots: string[] = [];
  for (const ws of Object.values(obj(lock.workspaces) ?? {})) {
    const w = obj(ws);
    roots.push(...keys(w?.dependencies), ...keys(w?.optionalDependencies), ...keys(w?.peerDependencies));
  }
  const all = new Set<string>();
  for (const value of Object.values(packages)) {
    if (Array.isArray(value) && typeof value[0] === 'string') all.add(identName(value[0]));
  }
  const reached = new Set<string>();
  const visited = new Set<string>();
  const queue: string[] = roots.filter((r) => r in packages);
  while (queue.length > 0) {
    const key = queue.shift() as string;
    if (visited.has(key)) continue;
    visited.add(key);
    const entry = packages[key];
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
    reached.add(identName(entry[0]));
    const meta = obj(entry.find((e, i) => i > 0 && obj(e) !== null));
    for (const dep of [...keys(meta?.dependencies), ...keys(meta?.optionalDependencies), ...keys(meta?.peerDependencies)]) {
      // Bun nests a conflicting version under its parent's key: `parent/dep` wins over the hoisted `dep`.
      const nested = `${key}/${dep}`;
      if (nested in packages) queue.push(nested);
      else if (dep in packages) queue.push(dep);
    }
  }
  return (name) => (reached.has(name) ? 'production' : all.has(name) ? 'dev' : 'unknown');
}

/** The first classifier that knows the name wins; the manifest alone covers only direct dependencies. */
export function combine(classifiers: (ClassifyDep | null)[]): ClassifyDep {
  const list = classifiers.filter((c): c is ClassifyDep => c !== null);
  return (name) => {
    for (const classify of list) {
      const c = classify(name);
      if (c !== 'unknown') return c;
    }
    return 'unknown';
  };
}

/** A root file's raw text through the contents API, or null when it does not exist. */
export async function rawFile(gh: Gh, fullName: string, file: string): Promise<string | null> {
  try {
    return await gh(['-H', 'Accept: application/vnd.github.raw', `repos/${fullName}/contents/${file}`]);
  } catch {
    return null;
  }
}

/** Reads the root lockfiles through the GitHub API (nothing is cloned or run) and returns the combined classifier. */
export async function loadDepClassifier(gh: Gh, fullName: string): Promise<ClassifyDep> {
  const [lock, bun, manifest] = await Promise.all([
    rawFile(gh, fullName, 'package-lock.json'),
    rawFile(gh, fullName, 'bun.lock'),
    rawFile(gh, fullName, 'package.json'),
  ]);
  return combine([
    lock === null ? null : classifierFromPackageLock(lock),
    bun === null ? null : classifierFromBunLock(bun),
    manifest === null ? null : classifierFromManifest(manifest),
  ]);
}
