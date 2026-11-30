import * as esbuild from 'esbuild';

const isDev = process.argv.includes('--dev');
const isWatch = process.argv.includes('--watch');

const common = {
  bundle: true,
  minify: !isDev,
  // 'external': emit .map files without a sourceMappingURL comment. The vsix
  // excludes dist/**/*.map, so a comment is a dangling pointer the webview
  // tries to fetch — CSP (default-src 'none', no connect-src) blocks it and
  // logs a violation for every lazily injected bundle.
  sourcemap: isDev ? 'external' : false,
  pure: isDev ? [] : ['console.log', 'console.warn', 'console.info', 'console.debug', 'console.trace'],
  // Disables the provider's integration-test seam: the minified release bundles
  // drop the dead branches outright, dev bundles keep them as `if (false)`.
  // scripts/build-integration-tests.mjs rebuilds the desktop host with it on.
  define: { PLAINMARK_TEST_HOOK: 'false' },
};

// The webview keeps @codemirror/language-data's registry (names, aliases) but
// none of its grammars: its dynamic imports become stubs, and the grammars ship
// as dist/grammars.js, injected on demand by src/webview/grammar_loader.ts.
const stub_grammar_imports = {
  name: 'stub-grammar-imports',
  setup(build) {
    build.onResolve({ filter: /^@codemirror\// }, (args) =>
      args.kind === 'dynamic-import' &&
      /[\\/]@codemirror[\\/]language-data[\\/]/.test(args.importer)
        ? { path: args.path, namespace: 'grammar-stub' }
        : undefined,
    );
    build.onLoad({ filter: /.*/, namespace: 'grammar-stub' }, (args) => ({
      contents: `throw new Error(${JSON.stringify(`${args.path} is only in dist/grammars.js`)});`,
    }));
  },
};

// Must match shared_modules in src/webview/grammar_loader.ts: grammars.js
// borrows the webview's instances so facets, node props and tags are shared.
const grammar_shared = [
  '@codemirror/autocomplete',
  '@codemirror/lang-markdown',
  '@codemirror/lang-yaml',
  '@codemirror/language',
  '@codemirror/state',
  '@codemirror/view',
  '@lezer/common',
  '@lezer/highlight',
];
const share_webview_modules = {
  name: 'share-webview-modules',
  setup(build) {
    build.onResolve({ filter: /^@(codemirror|lezer)\/[^/]+$/ }, (args) =>
      grammar_shared.includes(args.path)
        ? { path: args.path, namespace: 'webview-shared' }
        : undefined,
    );
    build.onLoad({ filter: /.*/, namespace: 'webview-shared' }, (args) => ({
      contents: `module.exports = window.__plainmark_grammar_deps[${JSON.stringify(args.path)}];`,
    }));
  },
};

const configs = [
  {
    ...common,
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.cjs',
    platform: 'node',
    format: 'cjs',
    external: ['vscode'],
    target: 'node22',
  },
  {
    ...common,
    entryPoints: ['src/extension.web.ts'],
    outfile: 'dist/extension.web.cjs',
    platform: 'browser',
    format: 'cjs',
    external: ['vscode'],
    target: 'es2022',
  },
  {
    ...common,
    entryPoints: ['src/webview/index.ts'],
    outfile: 'dist/webview.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    plugins: [stub_grammar_imports],
  },
  {
    ...common,
    entryPoints: ['src/webview/grammars-bundle.ts'],
    outfile: 'dist/grammars.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    plugins: [share_webview_modules],
  },
  {
    ...common,
    entryPoints: ['src/webview/mathjax-bundle.ts'],
    outfile: 'dist/mathjax.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
  },
  {
    ...common,
    entryPoints: ['src/webview/mermaid-bundle.ts'],
    outfile: 'dist/mermaid.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
  },
];

if (isWatch) {
  const contexts = await Promise.all(configs.map((c) => esbuild.context(c)));
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  await import('./copy-fonts.mjs');
  console.log('[build] watching...');
} else {
  await Promise.all(configs.map((c) => esbuild.build(c)));
  await import('./copy-fonts.mjs');
}
