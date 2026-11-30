import { describe, expect, it } from 'vitest';
import { Text } from '@codemirror/state';
import { evict_unreferenced } from './result_cache.js';

describe('evict_unreferenced MATH-R-6', () => {
  const doc = Text.of(['a $x$ b $y$ c $z$']);

  it('drops unreferenced entries first and keeps referenced ones', () => {
    const prev = new Map<string, number>();
    const next = new Map([
      ['gone', 0],
      ['x', 1],
      ['y', 2],
      ['z', 3],
    ]);
    evict_unreferenced(prev, next, 2, doc, (k) => k);
    expect([...next.keys()]).toEqual(['x', 'y', 'z']);
  });

  it('skips rescanning a cache of live entries until it doubles', () => {
    let calls = 0;
    const source_of = (k: string) => (calls++, k);
    const first = new Map([
      ['x', 1],
      ['y', 2],
      ['z', 3],
    ]);
    evict_unreferenced(new Map(), first, 2, doc, source_of);
    expect(calls).toBe(3);

    calls = 0;
    const second = new Map([...first, ['gone', 4]]);
    evict_unreferenced(first, second, 2, doc, source_of);
    expect(calls).toBe(0);

    const third = new Map([...second, ['gone2', 5], ['gone3', 6], ['gone4', 7]]);
    evict_unreferenced(second, third, 2, doc, source_of);
    expect(calls).toBeGreaterThan(0);
    expect([...third.keys()]).toEqual(['x', 'y', 'z']);
  });
});
