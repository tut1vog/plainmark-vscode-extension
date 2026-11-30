import { syntaxTree } from '@codemirror/language';
import { type EditorState, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import type { SyntaxNode, SyntaxNodeRef } from '@lezer/common';
import { ancestor, count_ancestors } from '../tree_ancestors.js';
import type { NodeHandler } from './inline_decorations.js';
import { item_content_column, list_continuation_caret_filter } from './list_continuation.js';
import { marker_end_with_space } from './marker_end.js';

function find_first_child(node: SyntaxNode, name: string): SyntaxNode | null {
  for (let c = node.firstChild; c; c = c.nextSibling) if (c.name === name) return c;
  return null;
}

const list_marker_mark = Decoration.mark({ class: 'plainmark-list-marker' });
// Shared by both list whitespace hides so inline_bundle can make them atomic.
export const list_indent_hide = Decoration.replace({});
const task_marker_hidden = Decoration.mark({ class: 'plainmark-list-marker-hidden' });

// Where the marker hide starts. Outside a quote: LINE START — leading nesting
// whitespace is swallowed so nesting comes purely from the
// --plainmark-list-depth padding. Inside a quote: just past the quote prefix
// (the last QuoteMark plus its one trailing space). The `> ` prefix itself
// must stay in flow — its transparent QuoteMark span draws the quote's
// nesting bar and its advance backs the hanging indent; hiding it kills the
// bar and paints the bullet at the border column. The nesting spaces after
// the prefix ARE hidden, like outside: the nesting step is depth-driven —
// in-flow marker margin for the first row (lists_theme quote rules) and
// indent units in the quote's line padding for wrapped rows (blockquote.ts
// quoted_list_indent_units) — so a nested marker aligns with its parent's
// text column instead of drifting by the source space count.
function marker_hide_from(state: EditorState, line_from: number, mark_from: number): number {
  let end = line_from;
  syntaxTree(state).iterate({
    from: line_from,
    to: mark_from,
    enter(node) {
      if (node.name === 'QuoteMark' && node.to <= mark_from && node.to > end) end = node.to;
    },
  });
  if (end === line_from) return line_from;
  return marker_end_with_space(state.doc, end);
}

// Per-depth line decorations are cached so equal depths share one instance.
const list_item_lines = new Map<number, Decoration>();
function list_item_line(depth: number): Decoration {
  let deco = list_item_lines.get(depth);
  if (!deco) {
    deco = Decoration.line({
      class: 'plainmark-list-item',
      attributes: {
        style: `--plainmark-list-depth: ${depth}`,
        // Depth-cycled-glyph bucket — capped at 2 so level 3+ share one glyph.
        'data-list-depth': String(Math.min(depth, 2)),
      },
    });
    list_item_lines.set(depth, deco);
  }
  return deco;
}

// Paragraph lines of an item after its marker line — an indented or lazy
// wrap of the first paragraph, or a later paragraph of a loose item — hang at
// the item's text column: depth padding without the marker line's negative
// text-indent, and the source's leading whitespace hidden (CommonMark strips
// it from paragraph continuation lines). Quoted lines keep the status quo,
// like nested fences: the quote's inline net-to-zero indent owns geometry.
const list_continuation_lines = new Map<number, Decoration>();
function list_continuation_line(depth: number): Decoration {
  let deco = list_continuation_lines.get(depth);
  if (!deco) {
    deco = Decoration.line({
      class: 'plainmark-list-continuation',
      attributes: { style: `--plainmark-list-depth: ${depth}` },
    });
    list_continuation_lines.set(depth, deco);
  }
  return deco;
}

function continuation_decorations(
  item: SyntaxNode,
  state: EditorState,
  depth: number,
  marker_line_from: number,
): Range<Decoration>[] {
  const decorations: Range<Decoration>[] = [];
  const doc = state.doc;
  const content_column = item_content_column(state, item) ?? Infinity;
  for (let c = item.firstChild; c; c = c.nextSibling) {
    if (c.name !== 'Paragraph') continue;
    const last = doc.lineAt(c.to).number;
    for (let i = doc.lineAt(c.from).number; i <= last; i++) {
      const line = doc.line(i);
      if (line.from === marker_line_from) continue;
      decorations.push(list_continuation_line(depth).range(line.from));
      const hide = Math.min(/^[ \t]*/.exec(line.text)![0].length, content_column);
      if (hide > 0) decorations.push(list_indent_hide.range(line.from, line.from + hide));
    }
  }
  return decorations;
}

export class ListBulletWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }
  // The marker is drawn by the .plainmark-list-bullet::before theme rules
  // (CSS box geometry) so a plainmark.styles override takes effect live.
  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'plainmark-list-bullet';
    return span;
  }
  override ignoreEvent(): boolean {
    return false;
  }
}

const bullet_replace = Decoration.replace({ widget: new ListBulletWidget() });

const list_item_handler: NodeHandler = {
  nodeNames: ['ListItem'],
  handle(node: SyntaxNodeRef, state: EditorState): Range<Decoration>[] {
    const n = node.node;
    const own_line = state.doc.lineAt(n.from);
    const line_from = own_line.from;
    const mark = find_first_child(n, 'ListMark');
    const is_ordered = mark
      ? /^\d/.test(state.doc.sliceString(mark.from, mark.to))
      : false;
    const is_task = find_first_child(n, 'Task') !== null;
    // Space-gate (Typora): a lone bullet marker with nothing after it on its own line stays plain text — otherwise the just-typed `-` is instantly swallowed by the glyph (lezer parses it as an empty list item).
    if (mark && !is_ordered && mark.to === own_line.to) return [];
    // No list construct reveals (Typora B2): a source-true indent on the caret line shifts the line on enter/leave, since depth·indent-unit ≠ the source spaces' advance (LIST-I-3).
    const depth = count_ancestors(n, 'ListItem');
    const decorations: Range<Decoration>[] = [list_item_line(depth).range(line_from)];
    if (ancestor(n, 'Blockquote') === null) {
      decorations.push(...continuation_decorations(n, state, depth, line_from));
    }
    if (!mark) return decorations;

    // Hide the source's leading whitespace so nesting comes purely from the
    // --plainmark-list-depth padding, not from the source space count —
    // except inside a quote, where the prefix and nesting spaces stay in
    // flow (see marker_hide_from).
    const hide_from = marker_hide_from(state, line_from, mark.from);
    if (is_ordered) {
      if (mark.from > hide_from) decorations.push(list_indent_hide.range(hide_from, mark.from));
      decorations.push(list_marker_mark.range(mark.from, mark.to));
    } else if (is_task) {
      // Hide the raw "- " with a zero-font-size mark, not Decoration.replace — a line-leading replace widget flickers drawSelection.
      decorations.push(
        task_marker_hidden.range(hide_from, marker_end_with_space(state.doc, mark.to)),
      );
    } else {
      decorations.push(bullet_replace.range(hide_from, marker_end_with_space(state.doc, mark.to)));
    }
    return decorations;
  },
};

export function toggle_task_marker(view: EditorView, marker_from: number): boolean {
  const state = view.state;
  const node = syntaxTree(state).resolveInner(marker_from, 1);
  if (node.name !== 'TaskMarker' || node.to - node.from !== 3) return false;
  const middle = state.doc.sliceString(marker_from + 1, marker_from + 2);
  let new_byte: string;
  if (middle === ' ') new_byte = 'x';
  else if (middle === 'x' || middle === 'X') new_byte = ' ';
  else return false;
  view.dispatch({
    changes: { from: marker_from + 1, to: marker_from + 2, insert: new_byte },
    userEvent: 'input.toggle',
  });
  return true;
}

class TaskCheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  override eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked;
  }
  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'plainmark-task-checkbox';
    if (this.checked) input.checked = true;
    input.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    input.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const pos = view.posAtDOM(input);
      toggle_task_marker(view, pos);
    });
    return input;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

const task_checked_line = Decoration.line({ class: 'plainmark-task-checked' });

const task_handler: NodeHandler = {
  nodeNames: ['Task'],
  handle(node: SyntaxNodeRef, state: EditorState): Range<Decoration>[] {
    const marker = find_first_child(node.node, 'TaskMarker');
    if (!marker || marker.to - marker.from !== 3) return [];
    const middle = state.doc.sliceString(marker.from + 1, marker.from + 2);
    const checked = middle === 'x' || middle === 'X';

    const decorations: Range<Decoration>[] = [];
    if (checked) {
      const line_from = state.doc.lineAt(node.from).from;
      decorations.push(task_checked_line.range(line_from));
    }
    decorations.push(
      Decoration.replace({ widget: new TaskCheckboxWidget(checked) }).range(
        marker.from,
        marker.to,
      ),
    );
    return decorations;
  },
};

export const list_handlers: readonly NodeHandler[] = [list_item_handler, task_handler];

const lists_theme = EditorView.theme({
  // padding-top, not margin-top: a margin-top variant desynced CM6's height map for nested lists (cumulative margins → ArrowUp / posAtCoords skipped lines). Padding is measured by getBoundingClientRect on .cm-line, so the height map stays in sync.
  '.plainmark-list-item + .plainmark-list-item': {
    paddingTop: 'var(--plainmark-list-item-spacing, 0.25em)',
  },
  // Hanging-indent: padding-left reserves (depth + 1) indent units, negative text-indent pulls the first line back one unit so the marker hangs there. --plainmark-list-depth is set per line by list_item_line(); the bullet widget is sized to one unit (below), so wrapped lines and each deeper nesting level both align to the parent's text column. Horizontal-only.
  '.plainmark-list-item': {
    paddingLeft:
      'calc((var(--plainmark-list-depth, 0) + 1) * var(--plainmark-list-indent, 1em))',
    textIndent: 'calc(-1 * var(--plainmark-list-indent, 1em))',
  },
  '.plainmark-list-continuation': {
    paddingLeft:
      'calc((var(--plainmark-list-depth, 0) + 1) * var(--plainmark-list-indent, 1em))',
  },
  '.plainmark-list-marker': {
    color:
      'var(--plainmark-list-marker-color, var(--vscode-descriptionForeground, currentColor))',
  },
  '.plainmark-list-marker-hidden': { fontSize: '0' },
  // The widget span stays display:inline — an inline-block sized span here
  // distorts CM6 caret/selection height (cursor geometry derives from adjacent
  // client rects; confirmed by the CM6 maintainer on discuss.codemirror.net).
  '.plainmark-list-bullet': {
    color:
      'var(--plainmark-list-marker-color, var(--vscode-descriptionForeground, currentColor))',
  },
  // Depth-cycled markers (disc -> ring -> square; square for level 3+) drawn as
  // CSS box geometry, not font glyphs — U+25CF/25CB/25A0 resolve from different
  // faces per host (Segoe UI vs Apple Symbols), so character markers render at
  // visibly different sizes across platforms. The tiny inline-block ::before is
  // far shorter than the line box, so it cannot inflate caret height; its
  // margin-right pads the marker column out to one indent unit so the hanging
  // indent (LIST-E-4) still aligns.
  '.plainmark-list-bullet::before': {
    content: '""',
    display: 'inline-block',
    boxSizing: 'border-box',
    width: 'var(--plainmark-list-bullet-size, 0.3em)',
    height: 'var(--plainmark-list-bullet-size, 0.3em)',
    marginRight:
      'calc(var(--plainmark-list-indent, 1em) - var(--plainmark-list-bullet-size, 0.3em))',
    borderRadius: '50%',
    backgroundColor: 'currentColor',
    verticalAlign: 'middle',
  },
  '.plainmark-list-item[data-list-depth="1"] .plainmark-list-bullet::before': {
    width: 'var(--plainmark-list-bullet-2-size, 0.3em)',
    height: 'var(--plainmark-list-bullet-2-size, 0.3em)',
    marginRight:
      'calc(var(--plainmark-list-indent, 1em) - var(--plainmark-list-bullet-2-size, 0.3em))',
    backgroundColor: 'transparent',
    border: 'max(1px, 0.075em) solid currentColor',
  },
  '.plainmark-list-item[data-list-depth="2"] .plainmark-list-bullet::before': {
    width: 'var(--plainmark-list-bullet-3-size, 0.26em)',
    height: 'var(--plainmark-list-bullet-3-size, 0.26em)',
    marginRight:
      'calc(var(--plainmark-list-indent, 1em) - var(--plainmark-list-bullet-3-size, 0.26em))',
    borderRadius: '0',
  },
  // Inside a quote the line's depth padding is overridden by the quote's
  // inline net-to-zero indent, and net-to-zero pins every first row at the
  // same origin — so the first-row nesting step must be IN-FLOW advance,
  // carried by the marker itself: each marker pushes right by depth·unit,
  // landing a nested marker on its parent's text column exactly like an
  // unquoted list. Wrapped rows get the matching step from the quote's line
  // padding (blockquote.ts quoted_list_indent_units). Margins and padding on
  // inline boxes are horizontal-only — no caret-height risk. The levels
  // enclosing the quote itself (--plainmark-quote-nest) are already on the
  // quote line's border, so only the levels inside the quote step here; on a
  // quote opening after the item's own marker (`- > q`) the step goes
  // negative and pulls the marker back into the border — margins only, a
  // negative padding is discarded.
  '.plainmark-blockquote .plainmark-list-bullet::before': {
    marginLeft:
      'calc((var(--plainmark-list-depth, 0) - var(--plainmark-quote-nest, 0)) * var(--plainmark-list-indent, 1em))',
  },
  '.plainmark-blockquote .plainmark-list-marker': {
    marginLeft:
      'calc((var(--plainmark-list-depth, 0) - var(--plainmark-quote-nest, 0)) * var(--plainmark-list-indent, 1em))',
  },
  '.plainmark-blockquote .plainmark-task-checkbox': {
    marginLeft:
      'calc((var(--plainmark-list-depth, 0) - var(--plainmark-quote-nest, 0)) * var(--plainmark-list-indent, 1em))',
  },
  '.plainmark-task-checkbox': {
    width: 'var(--plainmark-task-checkbox-size, 0.85em)',
    height: 'var(--plainmark-task-checkbox-size, 0.85em)',
    background:
      'var(--plainmark-task-checkbox-background, var(--vscode-checkbox-background, transparent))',
    borderColor:
      'var(--plainmark-task-checkbox-border-color, var(--vscode-checkbox-border, currentColor))',
    accentColor:
      'var(--plainmark-task-checkbox-mark-color, var(--vscode-checkbox-foreground, currentColor))',
    verticalAlign: 'middle',
    margin: '0 0.25em 0 0',
    cursor: 'pointer',
  },
  '.plainmark-task-checked': {
    color: 'var(--plainmark-task-checked-color, var(--vscode-descriptionForeground, inherit))',
    textDecoration: 'var(--plainmark-task-checked-decoration, line-through)',
  },
});

// The decoration plugin and the bullet atomic-ranges provider live in
// inline_bundle.ts — the latter reads the shared plugin's decorations.
export const lists_extension = [lists_theme, list_continuation_caret_filter];
