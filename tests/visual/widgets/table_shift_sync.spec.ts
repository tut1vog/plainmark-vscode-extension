import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EditorView } from '@codemirror/view';
import { syncAnnotation } from '../../../src/webview/sync.js';
import { get_cell, mount_editor, next_frame } from '../util.js';

function press(td: HTMLTableCellElement): void {
  const rect = td.getBoundingClientRect();
  td.dispatchEvent(
    new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + 10,
      clientY: rect.top + rect.height / 2,
    }),
  );
  document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
}

const INTRO = 'intro\n\n';
const TABLE = '| a | b |\n|---|---|\n| 1 | 2 |\n';

describe('table widget under edits that only shift it', () => {
  let container: HTMLElement;
  let view: EditorView;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    view?.destroy();
    container.remove();
  });

  it('TBL-R-17: typing above the table keeps every cell DOM node in place', async () => {
    view = mount_editor(container, INTRO + TABLE);
    await next_frame();
    const td = get_cell(container, 1, 1);
    const content = td.firstChild;
    expect(content).not.toBeNull();

    view.dispatch({ changes: { from: 0, insert: 'x' } });
    await next_frame();
    await next_frame();

    expect(get_cell(container, 1, 1)).toBe(td);
    expect(td.firstChild).toBe(content);
    expect(td.textContent).toBe('2');
  });

  it('TBL-R-21: an edit inside one cell re-emits only that cell', async () => {
    const doc = INTRO + '| a | b |\n|---|---|\n| 1 | ![pic](p.png) |\n';
    view = mount_editor(container, doc);
    await next_frame();
    const img = get_cell(container, 1, 1).querySelector('img');
    expect(img).not.toBeNull();
    const header = get_cell(container, 0, 0).firstChild;

    const cell_pos = doc.indexOf('| 1 |') + 2;
    view.dispatch({ changes: { from: cell_pos, to: cell_pos + 1, insert: '9' } });
    await next_frame();
    await next_frame();

    expect(get_cell(container, 1, 0).textContent).toBe('9');
    expect(get_cell(container, 1, 1).querySelector('img')).toBe(img);
    expect(get_cell(container, 0, 0).firstChild).toBe(header);
  });

  it('TBL-R-21: typing that widens a column in the active cell keeps other cells in place', async () => {
    view = mount_editor(container, INTRO + '| a | b |\n|---|---|\n| 1 | ![pic](p.png) |\n');
    await next_frame();
    const img = get_cell(container, 1, 1).querySelector('img');
    expect(img).not.toBeNull();
    press(get_cell(container, 1, 0));
    await next_frame();
    await next_frame();
    const root = container.querySelector('.plainmark-table-cell-edit .cm-editor') as HTMLElement;
    const sub = EditorView.findFromDOM(root);
    if (!sub) throw new Error('no active subview');

    sub.dispatch({ changes: { from: 1, insert: 'widened' }, userEvent: 'input.type' });
    await next_frame();
    await next_frame();

    expect(view.state.doc.toString()).toContain('| 1widened |');
    expect(get_cell(container, 1, 1).querySelector('img')).toBe(img);
  });

  it('TBL-I-40: a host sync that rewrites the active cell does not steal focus', async () => {
    view = mount_editor(container, INTRO + TABLE);
    await next_frame();
    press(get_cell(container, 1, 0));
    await next_frame();
    await next_frame();
    const sub = container.querySelector('.plainmark-table-cell-edit .cm-content') as HTMLElement;
    expect(sub).not.toBeNull();
    expect(document.activeElement).toBe(sub);

    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    expect(document.activeElement).toBe(input);

    // One outside edit spanning the intro and the active cell (`1` → `9`),
    // as a find-and-replace in a split text editor would arrive.
    const cell_pos = (INTRO + TABLE).indexOf('| 1 |') + 2;
    view.dispatch({
      changes: [
        { from: 0, to: 5, insert: 'intros' },
        { from: cell_pos, to: cell_pos + 1, insert: '9' },
      ],
      annotations: [syncAnnotation.of(true)],
    });

    expect(document.activeElement).toBe(input);
    input.remove();
  });
});
