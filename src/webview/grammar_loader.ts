import * as autocomplete from '@codemirror/autocomplete';
import * as lang_markdown from '@codemirror/lang-markdown';
import * as lang_yaml from '@codemirror/lang-yaml';
import * as language from '@codemirror/language';
import type { LanguageSupport } from '@codemirror/language';
import * as state from '@codemirror/state';
import * as view from '@codemirror/view';
import * as lezer_common from '@lezer/common';
import * as lezer_highlight from '@lezer/highlight';
import { create_lazy_bundle } from './widgets/lazy_bundle.js';

declare global {
  interface Window {
    __plainmark_grammars?: { url: string; nonce: string };
    __plainmark_grammar_deps?: Record<string, unknown>;
    PlainmarkGrammars?: { load(name: string): Promise<LanguageSupport> };
  }
}

// dist/grammars.js imports these from the webview (scripts/build.mjs maps them
// to this table) so its parsers share the editor's facets, node props and tags.
const shared_modules: Record<string, unknown> = {
  '@codemirror/autocomplete': autocomplete,
  '@codemirror/lang-markdown': lang_markdown,
  '@codemirror/lang-yaml': lang_yaml,
  '@codemirror/language': language,
  '@codemirror/state': state,
  '@codemirror/view': view,
  '@lezer/common': lezer_common,
  '@lezer/highlight': lezer_highlight,
};

// The fenced-code grammars (dist/grammars.js) are injected on the first fence
// whose info string names a language — fence-free docs never load them.
const bundle = create_lazy_bundle({
  name: 'grammars',
  ready: () => !!window.PlainmarkGrammars,
  boot: () => {
    window.__plainmark_grammar_deps = shared_modules;
    return window.__plainmark_grammars;
  },
});

export function load_grammar(name: string): Promise<LanguageSupport> {
  return bundle.load().then(() => window.PlainmarkGrammars!.load(name));
}
