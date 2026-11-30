// Mirrors the host's SHELL-W-8 bootstrap so fenced code highlights from the
// built dist/grammars.js (run `pnpm run build:dev` first).
(
  window as unknown as { __plainmark_grammars: { url: string; nonce: string } }
).__plainmark_grammars = {
  url: '/dist/grammars.js',
  nonce: '',
};
