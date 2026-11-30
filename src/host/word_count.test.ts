import { describe, it, expect } from 'vitest';
import { count_words, word_count_label } from './word_count.js';

describe('count_words — SHELL-C-13', () => {
  it('empty document counts zero', () => {
    expect(count_words('')).toBe(0);
  });

  it('whitespace-only document counts zero', () => {
    expect(count_words('  \n\t \r\n ')).toBe(0);
  });

  it('counts whitespace-separated runs', () => {
    expect(count_words('one two three')).toBe(3);
  });

  it('a run of consecutive separators still splits into single words', () => {
    expect(count_words('one   two\n\nthree\tfour')).toBe(4);
  });

  it('CRLF and LF documents count identically', () => {
    expect(count_words('a\r\nb\r\nc')).toBe(count_words('a\nb\nc'));
  });

  it('leading and trailing whitespace add no words', () => {
    expect(count_words('  word  ')).toBe(1);
  });

  it('markdown tokens count as words (documented v1 semantics)', () => {
    // `#`, `---`, `|` are non-whitespace runs; the v1 counter does not parse markdown.
    expect(count_words('# Title\n\n---\n\n| a | b |')).toBe(8);
  });

  it('an unspaced run of Chinese counts one word per character', () => {
    expect(count_words('这是一行没有空格的中文')).toBe(11);
  });

  it('CJK punctuation separates without counting as a word', () => {
    expect(count_words('今天天气很好，我们去公园吧。')).toBe(12);
  });

  it('mixed CJK and latin counts each side by its own rule', () => {
    // 4 Han characters + `VS` + `Code`
    expect(count_words('用VS Code写中文')).toBe(6);
  });

  it('kana counts one word per character', () => {
    expect(count_words('これはテストです')).toBe(8);
  });

  it('hangul stays whitespace-counted', () => {
    expect(count_words('안녕하세요 세계')).toBe(2);
  });

  it('fullwidth alphanumerics still count as whitespace-separated runs', () => {
    expect(count_words('ＡＢＣ １２３')).toBe(2);
  });
});

describe('count_words — matches the regex reference SHELL-C-13', () => {
  // The pre-scan regex implementation, kept as the oracle for the scanning loop.
  function reference(text: string): number {
    const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;
    const punct = /[\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/gu;
    const cjk_count = text.match(cjk)?.length ?? 0;
    return cjk_count + (text.replace(cjk, ' ').replace(punct, ' ').match(/\S+/g)?.length ?? 0);
  }

  // Covers ASCII and Unicode whitespace, CJK punctuation edges, kana, Hangul,
  // fullwidth forms, astral Han, emoji, and lone surrogates.
  // prettier-ignore
  const alphabet = [
    'a', 'Z', '1', '#', '|', '-', ' ', '\t', '\n', '\r', '\v', '\f', '\x1c', '\u00a0', '\u1680',
    '\u2000', '\u200a', '\u200b', '\u2028', '\u202f', '\u205f', '\u3000', '\ufeff', '中', '文', 'あ',
    'ア', 'ｱ', 'ー', '々', '〆', '、', '。', '〿', '！', '／', '０', '：', '＠', 'Ａ', '［', '｀', 'ａ', '｛', '･',
    'ｦ', '안', 'é', 'ß', '\u{20000}', '\u{1f600}', '\ud800', '\udc00',
  ];

  it('agrees on the hand-written cases', () => {
    for (const text of [
      '',
      ' ',
      '中',
      'a中b',
      'a，b',
      '\u{20000}\u{20001}',
      'x\u{1f600}y z',
      '\ud800 \udc00',
    ]) {
      expect(count_words(text)).toBe(reference(text));
    }
  });

  it('agrees on random mixed-script strings', () => {
    let seed = 1;
    const rand = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 2000; round++) {
      let text = '';
      const len = rand(40);
      for (let i = 0; i < len; i++) text += alphabet[rand(alphabet.length)];
      expect(count_words(text), JSON.stringify(text)).toBe(reference(text));
    }
  });
});

describe('word_count_label — SHELL-C-13', () => {
  it('zero is plural', () => {
    expect(word_count_label(0)).toBe('0 Words');
  });

  it('one is singular', () => {
    expect(word_count_label(1)).toBe('1 Word');
  });

  it('many is plural', () => {
    expect(word_count_label(123)).toBe('123 Words');
  });
});
