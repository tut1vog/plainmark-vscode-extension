// Self-contained IIFE entry for dist/grammars.js — the @codemirror/language-data
// grammars, lazy-loaded by grammar_loader.ts on the first tagged fence.
import { languages } from '@codemirror/language-data';

window.PlainmarkGrammars = {
  load(name) {
    const desc = languages.find((l) => l.name === name);
    return desc ? desc.load() : Promise.reject(new Error(`no grammar named ${name}`));
  },
};
