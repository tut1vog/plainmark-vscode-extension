// mermaid.initialize() is global: a render still queued when the theme switches
// comes out in the new palette and must not be cached under the old theme key.
// mermaid.render is mocked (window.PlainmarkMermaid); each SVG records the
// color mode configured when the render settles.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EditorView } from '@codemirror/view';
import { mermaid_theme_field, set_mermaid_theme } from '../../../src/webview/widgets/mermaid.js';
import { mount_editor } from '../util.js';

interface MermaidGlobal {
  PlainmarkMermaid?: {
    initialize(config: { themeVariables?: { darkMode?: boolean } }): void;
    render(id: string, text: string): Promise<{ svg: string }>;
  };
}

describe('mermaid theme switch during a queued render MMD-E-6', () => {
  let container: HTMLElement;
  let view: EditorView | undefined;
  let configured_dark = false;
  let queued: Array<() => void> = [];

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    queued = [];
    (window as MermaidGlobal).PlainmarkMermaid = {
      initialize: (config) => {
        configured_dark = config.themeVariables?.darkMode === true;
      },
      render: (id) =>
        new Promise((resolve) => {
          if (id.includes('preview')) return;
          queued.push(() =>
            resolve({ svg: `<svg data-mode="${configured_dark ? 'dark' : 'light'}"></svg>` }),
          );
        }),
    };
  });

  afterEach(() => {
    delete (window as MermaidGlobal).PlainmarkMermaid;
    view?.destroy();
    view = undefined;
    container.remove();
  });

  it('switching back to the first theme renders in its own palette', async () => {
    const doc = 'above\n\n```mermaid\ngraph TD; A-->B\n```\n\nbelow';
    view = mount_editor(container, doc);
    const light = view.state.field(mermaid_theme_field);
    const dark = 'dark:#000:#fff:#111:#222';
    const settle_all = (): void => {
      const pending = queued;
      queued = [];
      for (const resolve of pending) resolve();
    };
    await expect.poll(() => queued.length, { timeout: 30000, interval: 20 }).toBe(1);

    view.dispatch({ effects: set_mermaid_theme.of(dark) });
    await expect.poll(() => queued.length, { timeout: 30000, interval: 20 }).toBe(2);
    settle_all();
    const mode = (): string | null =>
      container.querySelector('.plainmark-mermaid-block svg')?.getAttribute('data-mode') ?? null;
    await expect.poll(mode, { timeout: 30000, interval: 20 }).toBe('dark');

    view.dispatch({ effects: set_mermaid_theme.of(light) });
    await expect.poll(() => queued.length, { timeout: 30000, interval: 20 }).toBe(1);
    settle_all();
    await expect.poll(mode, { timeout: 30000, interval: 20 }).toBe('light');
  });
});
