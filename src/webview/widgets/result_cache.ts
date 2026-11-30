import type { Text } from '@codemirror/state';

// Past `cap`, drop the oldest entries whose source no longer appears in the
// document; `source_of` returns null for a key that can never be read again.
export function evict_unreferenced<V>(
  cache: Map<string, V>,
  cap: number,
  doc: Text,
  source_of: (key: string) => string | null,
): void {
  if (cache.size <= cap) return;
  const text = doc.toString();
  for (const key of cache.keys()) {
    if (cache.size <= cap) return;
    const src = source_of(key);
    if (src === null || !in_document(src, text)) cache.delete(key);
  }
}

// Conservative: block sources drop quote prefixes and container indent, so
// match each trimmed line rather than the whole source.
function in_document(src: string, text: string): boolean {
  return src.split('\n').every((line) => text.includes(line.trim()));
}
