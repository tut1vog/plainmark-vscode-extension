const cjk_char = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/uy;
const separator = /[\s\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/uy;

// Single scan: building a match array per word costs tens of ms on MB-sized documents.
export function count_words(text: string): number {
  let count = 0;
  let in_word = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) {
        in_word = false;
      } else if (!in_word) {
        count++;
        in_word = true;
      }
      continue;
    }
    cjk_char.lastIndex = i;
    separator.lastIndex = i;
    if (cjk_char.test(text)) {
      count++;
      in_word = false;
    } else if (separator.test(text)) {
      in_word = false;
    } else if (!in_word) {
      count++;
      in_word = true;
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
  }
  return count;
}

export function word_count_label(count: number): string {
  return count === 1 ? '1 Word' : `${count} Words`;
}
