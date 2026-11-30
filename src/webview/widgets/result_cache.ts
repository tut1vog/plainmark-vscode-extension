import type { Text } from '@codemirror/state';

// Size at which the next scan runs, carried from each cache Map to its successor.
const next_scan = new WeakMap<Map<string, unknown>, number>();

// Past `cap`, drop the oldest entries whose source no longer appears in the
// document; `source_of` returns null for a key that can never be read again.
export function evict_unreferenced<V>(
  prev: Map<string, V>,
  cache: Map<string, V>,
  cap: number,
  doc: Text,
  source_of: (key: string) => string | null,
): void {
  const threshold = Math.max(cap, next_scan.get(prev) ?? cap);
  if (cache.size <= threshold) {
    next_scan.set(cache, threshold);
    return;
  }
  const text = doc.toString();
  for (const key of cache.keys()) {
    if (cache.size <= cap) break;
    const src = source_of(key);
    if (src === null || !in_document(src, text)) cache.delete(key);
  }
  // every scan costs a pass over the document per entry, so a cache of live
  // entries waits until it doubles before paying again
  next_scan.set(cache, cache.size > cap ? cache.size * 2 : cap);
}

// Conservative: block sources drop quote prefixes and container indent, so
// match each trimmed line rather than the whole source.
function in_document(src: string, text: string): boolean {
  return src.split('\n').every((line) => text.includes(line.trim()));
}
