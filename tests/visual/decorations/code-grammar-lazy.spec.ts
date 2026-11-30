import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EditorView } from '@codemirror/view';
import { mount_editor, move_cursor, next_frame } from '../util.js';

// Runs in its own iframe, so dist/grammars.js starts unloaded here even though
// other spec files have already highlighted fenced code.

function grammar_script_count(): number {
  return document.querySelectorAll('script[src$="/dist/grammars.js"]').length;
}

async function wait_for(selector: string, root: HTMLElement): Promise<Element | null> {
  for (let i = 0; i < 300; i++) {
    const el = root.querySelector(selector);
    if (el) return el;
    await next_frame();
  }
  return null;
}

describe('fenced-code grammars lazy load CBLK-R-13', () => {
  let container: HTMLElement;
  let view: EditorView | undefined;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    view?.destroy();
    view = undefined;
    container.remove();
  });

  it('fence-free and untagged-fence documents never inject the grammars bundle', async () => {
    view = mount_editor(container, 'hello\n\n```\nplain\n```\n\nworld');
    move_cursor(view, 0);
    await new Promise((r) => setTimeout(r, 100));
    expect(grammar_script_count()).toBe(0);
    expect(
      (window as unknown as { PlainmarkGrammars?: unknown }).PlainmarkGrammars,
    ).toBeUndefined();
  });

  it('a tagged fence renders plain first, then highlights without changing line geometry', async () => {
    view = mount_editor(container, 'x\n\n```javascript\nconst x = 1;\n```\n\ny');
    move_cursor(view, 0);
    const code_line = (): HTMLElement =>
      Array.from(container.querySelectorAll<HTMLElement>('.cm-line')).find((l) =>
        l.textContent?.includes('const x'),
      )!;
    expect(container.querySelector('.plainmark-syntax-keyword')).toBeNull();
    const before = code_line().getBoundingClientRect();
    expect(grammar_script_count()).toBe(1);

    expect(await wait_for('.plainmark-syntax-keyword', container)).not.toBeNull();
    const after = code_line().getBoundingClientRect();
    expect(after.top).toBe(before.top);
    expect(after.height).toBe(before.height);
    expect(grammar_script_count()).toBe(1);
  });

  it('fences in lists, quotes and callouts and aliased tags all highlight from the one bundle CBLK-R-16', async () => {
    const doc = [
      '- item',
      '',
      '  ```py',
      '  def f(): pass',
      '  ```',
      '',
      '> ```rust',
      '> fn main() {}',
      '> ```',
      '',
      '> [!NOTE]',
      '> ```asm',
      '> movl $1, %eax  # exit',
      '> ```',
      '',
      'end',
    ].join('\n');
    view = mount_editor(container, doc);
    move_cursor(view, doc.length);
    for (let i = 0; i < 300; i++) {
      if (
        container.querySelectorAll('.plainmark-syntax-keyword').length >= 2 &&
        container.querySelector('.plainmark-syntax-comment')
      )
        break;
      await next_frame();
    }
    const keywords = Array.from(container.querySelectorAll('.plainmark-syntax-keyword')).map(
      (k) => k.textContent,
    );
    expect(keywords).toContain('def');
    expect(keywords).toContain('fn');
    expect(container.querySelector('.plainmark-syntax-comment')?.textContent).toContain('# exit');
    expect(grammar_script_count()).toBe(1);
  });
});
