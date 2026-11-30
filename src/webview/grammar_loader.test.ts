import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// window/document are absent in the node unit env; the loader touches them
// only inside load_grammar, so each case stubs them on a fresh module.

type GrammarWindow = {
  __plainmark_grammars?: { url: string; nonce: string };
  __plainmark_grammar_deps?: Record<string, unknown>;
  PlainmarkGrammars?: { load(name: string): Promise<unknown> };
};

interface FakeScript {
  nonce: string;
  src: string;
  handlers: Record<string, () => void>;
  addEventListener(name: string, fn: () => void): void;
}

let win: GrammarWindow;
let script: FakeScript;
let append: ReturnType<typeof vi.fn>;

beforeEach(() => {
  win = {};
  script = {
    nonce: '',
    src: '',
    handlers: {},
    addEventListener(name, fn) {
      script.handlers[name] = fn;
    },
  };
  append = vi.fn();
  (globalThis as { window?: unknown }).window = win;
  (globalThis as { document?: unknown }).document = {
    createElement: () => script,
    head: { appendChild: append },
  };
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  delete (globalThis as { document?: unknown }).document;
});

describe('load_grammar lazy bundle CBLK-R-13', () => {
  it('injects the bootstrap script with its nonce, shares the editor modules, then loads by name', async () => {
    win.__plainmark_grammars = { url: 'grammars.js', nonce: 'n1' };
    vi.resetModules();
    const { load_grammar } = await import('./grammar_loader.js');
    const language = await import('@codemirror/language');
    const support = {};
    const pending = load_grammar('Python');

    expect(append).toHaveBeenCalledTimes(1);
    expect(script).toMatchObject({ src: 'grammars.js', nonce: 'n1' });
    expect(win.__plainmark_grammar_deps?.['@codemirror/language']).toBe(language);

    const load = vi.fn(() => Promise.resolve(support));
    win.PlainmarkGrammars = { load };
    script.handlers['load']();
    await expect(pending).resolves.toBe(support);
    expect(load).toHaveBeenCalledWith('Python');

    // Already loaded: no second injection.
    await load_grammar('Rust');
    expect(append).toHaveBeenCalledTimes(1);
  });
});
