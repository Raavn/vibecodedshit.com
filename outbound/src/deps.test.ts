import { describe, expect, it } from 'vitest';
import { classifierFromBunLock, classifierFromManifest, classifierFromPackageLock, combine, loadDepClassifier } from './deps.js';

describe('classifierFromPackageLock', () => {
  const lock = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { next: '1' }, devDependencies: { vitest: '1' } },
      'node_modules/next': { version: '13.0.0' },
      'node_modules/vitest': { version: '1.0.0', dev: true },
      'node_modules/tinypool': { version: '0.8.1', dev: true },
      'node_modules/cross-spawn': { version: '7.0.0', dev: true },
      'node_modules/next/node_modules/cross-spawn': { version: '6.0.0' },
    },
  });
  it('reads npm dev marks; a name ships when any copy is not dev-only', () => {
    const c = classifierFromPackageLock(lock);
    expect(c?.('next')).toBe('production');
    expect(c?.('tinypool')).toBe('dev');
    expect(c?.('cross-spawn')).toBe('production');
    expect(c?.('left-pad')).toBe('unknown');
  });
  it('reads a v1 lockfile', () => {
    const v1 = JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1', dev: true, dependencies: { b: { version: '1' } } } } });
    const c = classifierFromPackageLock(v1);
    expect(c?.('a')).toBe('dev');
    expect(c?.('b')).toBe('production');
  });
  it('returns null for junk', () => {
    expect(classifierFromPackageLock('nope')).toBeNull();
  });
});

describe('classifierFromBunLock', () => {
  const bun = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "app",
      "dependencies": { "react": "^19", "@supabase/supabase-js": "^2", },
      "devDependencies": { "vitest": "^1", },
    },
  },
  "packages": {
    "react": ["react@19.0.0", "", {}, "sha"],
    "@supabase/supabase-js": ["@supabase/supabase-js@2.0.0", "", { "dependencies": { "cross-fetch": "^4" } }, "sha"],
    "cross-fetch": ["cross-fetch@4.0.0", "", {}, "sha"],
    "vitest": ["vitest@1.0.0", "", { "dependencies": { "tinypool": "^0.8", "cross-fetch": "^3" } }, "sha"],
    "vitest/cross-fetch": ["cross-fetch@3.0.0", "", {}, "sha"],
    "tinypool": ["tinypool@0.8.1", "", {}, "sha"],
  },
}`;
  it('walks the graph from the production roots; what it never reaches is dev', () => {
    const c = classifierFromBunLock(bun);
    expect(c?.('react')).toBe('production');
    expect(c?.('@supabase/supabase-js')).toBe('production');
    expect(c?.('cross-fetch')).toBe('production');
    expect(c?.('tinypool')).toBe('dev');
    expect(c?.('vitest')).toBe('dev');
    expect(c?.('nope')).toBe('unknown');
  });
});

describe('classifierFromManifest and combine', () => {
  it('knows direct dependencies only, and the first classifier that knows a name wins', () => {
    const manifest = classifierFromManifest(JSON.stringify({ dependencies: { next: '1' }, devDependencies: { vitest: '1' } }));
    expect(manifest?.('next')).toBe('production');
    expect(manifest?.('vitest')).toBe('dev');
    expect(manifest?.('tinypool')).toBe('unknown');
    const c = combine([null, () => 'unknown', manifest]);
    expect(c('next')).toBe('production');
    expect(c('tinypool')).toBe('unknown');
  });
});

describe('loadDepClassifier', () => {
  it('reads root files raw through gh and tolerates missing ones', async () => {
    const asked: string[] = [];
    const c = await loadDepClassifier(async (args) => {
      const target = args[args.length - 1] ?? '';
      asked.push(target);
      if (target.endsWith('package.json')) return JSON.stringify({ dependencies: { next: '1' } });
      throw new Error('404');
    }, 'a/b');
    expect(asked.sort()).toEqual(['repos/a/b/contents/bun.lock', 'repos/a/b/contents/package-lock.json', 'repos/a/b/contents/package.json']);
    expect(c('next')).toBe('production');
  });
});
