import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import {
  EditorSelection,
  EditorState,
  type Extension,
  Facet,
  Prec,
  type Range,
  RangeSet,
  StateField,
  type Text,
  Transaction,
} from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, WidgetType, keymap } from '@codemirror/view';
import { clear_range_cells, dispatch_table_edit, make_cell_keymap } from './table_keymap.js';
import { set_cell_text } from './table_ops.js';
import {
  type CellCoord,
  type CellRange,
  cell_range_annotation,
  locate_band,
  normalize_cell_range,
  range_cells_text,
  range_contains,
  range_to_html,
  range_to_tsv,
  same_cell_range,
} from './table_cell_range.js';
import { show_table_context_menu } from './table_context_menu.js';
import { image_base_field } from './image.js';
import { cached_block_height, remember_block_height } from './widget_height_cache.js';
import { math_cache_field, math_cache_key, type MathResult, set_typeset_effect } from './math.js';
import {
  pointer_down_field,
  set_pointer_down,
} from '../decorations/pointer_state.js';
import { type Alignment, type TableModel, parse_cell_text } from './table_serialize.js';

export type { Alignment } from './table_serialize.js';
import { emit_table_cell } from './table_inline_emit.js';
import { table_sync_annotation } from './table_sync_annotation.js';
import type { OffsetRange } from '../ranges.js';
import {
  doc_change_regions,
  frontier_growth,
  merge_regions,
  tree_rebuilt_unbounded,
} from '../region_rebuild.js';
import { create_logger } from '../../log.js';
import { getSearchQuery, searchPanelOpen } from '@codemirror/search';
import { cell_search_extension } from './table_cell_search.js';

const log = create_logger('widget');

// Cell-subview extensions are supplied by the host context (index.ts / tests / editor_extensions.ts)
// via this facet — breaks the table ⇆ editor_extensions import cycle while keeping AC2's
// "same extensions inside cells as in the main editor" guarantee.
export const cell_subview_extensions = Facet.define<Extension[], Extension[]>({
  combine: (values) => values[0] ?? [],
});

export interface TableCellInfo {
  cell_from: number;
  cell_to: number;
  row_index: number;
  col_index: number;
}

export interface TableInfo {
  from: number;
  to: number;
  cells: TableCellInfo[];
  row_count: number;
  col_count: number;
  alignment: Alignment[];
}

interface TableCellNode {
  row_index: number;
  col_index: number;
  cell_node: SyntaxNode | null;
  range_from: number;
  range_to: number;
}

export interface TableExtraction {
  info: TableInfo;
  header_cells: TableCellNode[];
  body_cells: TableCellNode[];
}

function row_node_kind(name: string): 'header' | 'row' | null {
  if (name === 'TableHeader') return 'header';
  if (name === 'TableRow') return 'row';
  return null;
}

function extract_cell_ranges_in_row(row: SyntaxNode, doc: Text): Array<[number, number]> {
  // lezer-markdown emits one TableDelimiter per pipe; cell range = inter-pipe span (incl. padding); leading/trailing pipes optional in GFM.
  const delimiters: Array<[number, number]> = [];
  for (let c = row.firstChild; c; c = c.nextSibling) {
    if (c.name === 'TableDelimiter') delimiters.push([c.from, c.to]);
  }
  if (delimiters.length === 0) return [];

  const cells: Array<[number, number]> = [];
  const row_from = row.from;
  const row_to = row.to;

  if (delimiters[0][0] > row_from) {
    cells.push([row_from, delimiters[0][0]]);
  }
  for (let i = 0; i < delimiters.length - 1; i++) {
    cells.push([delimiters[i][1], delimiters[i + 1][0]]);
  }
  // The row node runs through trailing whitespace, which GFM does not count as a cell.
  const tail_from = delimiters[delimiters.length - 1][1];
  if (tail_from < row_to && /\S/.test(doc.sliceString(tail_from, row_to))) {
    cells.push([tail_from, row_to]);
  }
  return cells;
}

function find_cell_node(row: SyntaxNode, range_from: number, range_to: number): SyntaxNode | null {
  for (let c = row.firstChild; c; c = c.nextSibling) {
    if (c.name === 'TableCell' && c.from >= range_from && c.to <= range_to) return c;
  }
  return null;
}

function parse_alignment_marker(marker: string): Alignment {
  const left = marker.startsWith(':');
  const right = marker.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return null;
}

function extract_alignment(table_node: SyntaxNode, doc: Text, col_count: number): Alignment[] {
  // The delimiter row is a direct TableDelimiter child of Table between TableHeader and the first TableRow.
  let delim_row: SyntaxNode | null = null;
  let seen_header = false;
  for (let c = table_node.firstChild; c; c = c.nextSibling) {
    if (c.name === 'TableHeader') {
      seen_header = true;
      continue;
    }
    if (seen_header && c.name === 'TableDelimiter') {
      delim_row = c;
      break;
    }
  }
  const alignment: Alignment[] = Array.from({ length: col_count }, () => null);
  if (!delim_row) return alignment;
  const raw = doc.sliceString(delim_row.from, delim_row.to);
  const markers = raw
    .split('|')
    .map((m) => m.trim())
    .filter((m) => m.length > 0);
  for (let c = 0; c < col_count; c++) {
    if (c < markers.length) alignment[c] = parse_alignment_marker(markers[c]);
  }
  return alignment;
}

function extract_table_info(table_node: SyntaxNode, doc: Text): TableInfo {
  return extract_table_full(table_node, doc).info;
}

function extract_table_full(table_node: SyntaxNode, doc: Text): TableExtraction {
  const header_cells: TableCellNode[] = [];
  const body_cells: TableCellNode[] = [];
  let row_index = 0;
  let header_col_count = 0;
  // Track the last header/delimiter/row child's .to as the actual end of
  // structured table content. Lezer's Table.to can extend past the last row
  // when GFM absorbs a trailing non-row line (e.g., a single-char paragraph
  // below the table). Clamping info.to here keeps the block-replace decoration
  // scoped to the parsed rows; absorbed bytes remain caret-targetable doc lines.
  let last_row_to = table_node.from;

  for (let c = table_node.firstChild; c; c = c.nextSibling) {
    // The delimiter row is a direct TableDelimiter child of Table — structural content the clamp must include, else a header-only table ends at the header and its first edit duplicates the delimiter row as a phantom body row.
    if (c.name === 'TableDelimiter') {
      last_row_to = c.to;
      continue;
    }
    const kind = row_node_kind(c.name);
    if (!kind) continue;
    const row_cells = extract_cell_ranges_in_row(c, doc);
    // Skip rows with no TableDelimiter children — Lezer's GFM grammar wraps
    // a trailing non-pipe line as TableRow when it absorbs into the Table
    // node; treating it as a row would extend last_row_to past the real table.
    if (row_cells.length === 0) continue;
    if (kind === 'header') header_col_count = row_cells.length;
    const target = kind === 'header' ? header_cells : body_cells;
    for (let col_index = 0; col_index < row_cells.length; col_index++) {
      const [from, to] = row_cells[col_index];
      const cell_node = find_cell_node(c, from, to);
      target.push({
        row_index,
        col_index,
        cell_node,
        range_from: from,
        range_to: to,
      });
    }
    last_row_to = c.to;
    row_index += 1;
  }

  // MC1: header column count wins. Drop body cells past header_col_count.
  const trimmed_body = body_cells.filter((c) => c.col_index < header_col_count);
  const trimmed_header = header_cells.filter((c) => c.col_index < header_col_count);

  const cells: TableCellInfo[] = [];
  for (const c of trimmed_header) {
    cells.push({
      cell_from: c.range_from,
      cell_to: c.range_to,
      row_index: c.row_index,
      col_index: c.col_index,
    });
  }
  for (const c of trimmed_body) {
    cells.push({
      cell_from: c.range_from,
      cell_to: c.range_to,
      row_index: c.row_index,
      col_index: c.col_index,
    });
  }

  // GFM §4.10: zero-length placeholders so toDOM emits a full row of <td>s for underfilled body rows.
  const present: Set<string> = new Set();
  const last_to_by_row: Map<number, number> = new Map();
  for (const c of trimmed_header) {
    present.add(`${c.row_index},${c.col_index}`);
    const prev_to = last_to_by_row.get(c.row_index) ?? table_node.from;
    if (c.range_to > prev_to) last_to_by_row.set(c.row_index, c.range_to);
  }
  for (const c of trimmed_body) {
    present.add(`${c.row_index},${c.col_index}`);
    const prev_to = last_to_by_row.get(c.row_index) ?? table_node.from;
    if (c.range_to > prev_to) last_to_by_row.set(c.row_index, c.range_to);
  }
  for (let r = 0; r < row_index; r++) {
    const synthetic_pos = last_to_by_row.get(r) ?? table_node.from;
    for (let c = 0; c < header_col_count; c++) {
      if (present.has(`${r},${c}`)) continue;
      const placeholder: TableCellNode = {
        row_index: r,
        col_index: c,
        cell_node: null,
        range_from: synthetic_pos,
        range_to: synthetic_pos,
      };
      (r === 0 ? trimmed_header : trimmed_body).push(placeholder);
      cells.push({
        cell_from: synthetic_pos,
        cell_to: synthetic_pos,
        row_index: r,
        col_index: c,
      });
    }
  }

  const alignment = extract_alignment(table_node, doc, header_col_count);

  return {
    info: {
      from: table_node.from,
      to: last_row_to,
      cells,
      row_count: row_index,
      col_count: header_col_count,
      alignment,
    },
    header_cells: trimmed_header,
    body_cells: trimmed_body,
  };
}

// A quote-nested table starts after the line's `> ` prefix, and a block
// replace may only cover whole lines (a partial-line block widget splits a stub
// line and mis-maps DOM edits — see math.ts), so it takes display math's
// whole-line, non-block shape (MATH-E-13, TBL-R-20): the quote line's chrome
// stays on the .cm-line and the widget div reads as a block inside it.
export function quoted_table_span(state: EditorState, info: TableInfo): OffsetRange | null {
  const first = state.doc.lineAt(info.from);
  const before = state.doc.sliceString(first.from, info.from);
  if (!before.includes('>') || !/^[ \t>]*$/.test(before)) return null;
  const last = state.doc.lineAt(info.to);
  const after = state.doc.sliceString(info.to, last.to);
  return { from: first.from, to: /\S/.test(after) ? info.to : last.to };
}

// Returns every table the decoration walk reaches: document-level and
// quote-nested ones. A list-nested table is never reached (the walk does not
// enter a ListItem), so it is neither returned nor widgeted (TBL-R-12).
export function find_tables(state: EditorState): TableInfo[] {
  const tables: TableInfo[] = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === 'Document') return;
      if (node.name === 'Table') {
        try {
          tables.push(extract_table_info(node.node, state.doc));
        } catch (reason) {
          log.warn('table widget skipped', {
            from: node.from,
            to: node.to,
            reason: String(reason),
          });
        }
        return false;
      }
      if (node.node.parent?.name !== 'Document') return false;
      return;
    },
  });
  return tables;
}

// Same descent rule as find_tables. Runs per cell activation — resolves the one table at
// table_from instead of scanning every table in the document.
export function lookup_cell_range(
  state: EditorState,
  table_from: number,
  row_index: number,
  col_index: number,
): { cell_from: number; cell_to: number } | null {
  const extraction = locate_table_extraction(state, table_from);
  if (!extraction) return null;
  const c = extraction.info.cells.find(
    (cc) => cc.row_index === row_index && cc.col_index === col_index,
  );
  if (!c) return null;
  return { cell_from: c.cell_from, cell_to: c.cell_to };
}

function alignment_signature(alignment: Alignment[]): string {
  return alignment.map((a) => a ?? 'n').join(',');
}

// Cells' trimmed text — included in eq() so swaps and any other content-only
// change invalidate the widget and force updateDOM (which also refreshes the
// container's widget ref, keeping listeners' widget_from_td lookups fresh).
// Keyed by row/col: placeholders append at the END of `cells`, so a bare text
// join collides across edits that move content between underfilled rows.
function content_signature(cells: TableCellInfo[], doc: Text): string {
  return cells
    .map((c) => `${c.row_index},${c.col_index}=${doc.sliceString(c.cell_from, c.cell_to).trim()}`)
    .join('\x01');
}

function math_fingerprint_for_range(
  cache: Map<string, MathResult>,
  doc: Text,
  state: EditorState,
  table_from: number,
  table_to: number,
): string {
  const keys: string[] = [];
  syntaxTree(state).iterate({
    from: table_from,
    to: table_to,
    enter(node) {
      if (node.from < table_from || node.to > table_to) return;
      if (node.name === 'InlineMath' || node.name === 'BlockMath') {
        const first = node.node.firstChild;
        const last = node.node.lastChild;
        const src =
          first && last && first.from < last.from
            ? doc.sliceString(first.to, last.from)
            : doc.sliceString(node.from, node.to);
        const key = math_cache_key(node.name === 'BlockMath', src);
        if (cache.has(key)) keys.push(key);
      }
    },
  });
  keys.sort();
  return keys.join('|');
}

export function build_model_from_extraction(extraction: TableExtraction, doc: Text): TableModel {
  const { info, header_cells, body_cells } = extraction;
  const rows: string[][] = [];
  const ensure_row = (r: number) => {
    while (rows.length <= r) rows.push(Array.from({ length: info.col_count }, () => ''));
  };
  for (const c of header_cells) {
    ensure_row(c.row_index);
    rows[c.row_index][c.col_index] = parse_cell_text(
      doc.sliceString(c.range_from, c.range_to).trim(),
    );
  }
  for (const c of body_cells) {
    ensure_row(c.row_index);
    rows[c.row_index][c.col_index] = parse_cell_text(
      doc.sliceString(c.range_from, c.range_to).trim(),
    );
  }
  if (rows.length === 0) rows.push(Array.from({ length: info.col_count }, () => ''));
  return { rows, alignment: info.alignment };
}

function build_subview_extensions(state: EditorState, extra: Extension[] = []): Extension[] {
  const base = state.facet(cell_subview_extensions);
  return [
    ...base,
    // Main view owns the canonical history; every non-sync subview transaction
    // is tagged addToHistory.of(false) so the subview's local history stays
    // empty and a Mod-z fall-through to its historyKeymap is a no-op.
    EditorState.transactionExtender.of((tr) => {
      if (tr.annotation(table_sync_annotation)) return null;
      return { annotations: Transaction.addToHistory.of(false) };
    }),
    EditorView.theme({
      '&': { padding: '0', margin: '0' },
      '.cm-content': { padding: '0' },
      '.cm-line': { padding: '0' },
      '.cm-scroller': { overflow: 'visible', fontFamily: 'inherit' },
      '.cm-focused': { outline: 'none' },
      // lineWrapping's base theme puts anywhere-wrapping on .cm-content — match
      // the td defaults so wrapping doesn't shift when a cell activates.
      '.cm-content.cm-lineWrapping': {
        wordBreak: 'var(--plainmark-table-cell-word-break, normal)' as 'normal',
        overflowWrap: 'var(--plainmark-table-cell-overflow-wrap, break-word)' as 'break-word',
      },
    }),
    ...extra,
  ];
}

interface ActiveSubview {
  view: EditorView;
  main_view: EditorView;
  row_index: number;
  col_index: number;
  td: HTMLTableCellElement;
  subview_container: HTMLElement;
  // Multi-cell selection anchored at this cell (TBL-I-41); lives with the subview so teardown drops it.
  range: CellRange | null;
  detach: () => void;
}

// Snapshot of the active cell subview, keyed by the main view. The rebase
// ViewPlugin reads it to route an undo/redo (rebase in place, switch cell, or
// teardown); keying by view keeps two mounted main editors from sharing it.
export interface ActiveCellSnapshot {
  table_from: number;
  row: number;
  col: number;
  sub_view: EditorView;
}

const active_cell_snapshots = new WeakMap<EditorView, ActiveCellSnapshot>();

export function get_active_cell_snapshot(view: EditorView): ActiveCellSnapshot | null {
  return active_cell_snapshots.get(view) ?? null;
}

function set_active_cell_snapshot(view: EditorView, snapshot: ActiveCellSnapshot | null): void {
  if (snapshot === null) active_cell_snapshots.delete(view);
  else active_cell_snapshots.set(view, snapshot);
}

// CM6's updateDOM swaps tile.widget on existing DOM without re-binding listeners. Storing the current widget on the container lets listeners look it up at event time instead of closing over a stale instance.
type TableContainer = HTMLElement & {
  __plainmark_table_widget?: TableWidget;
  __plainmark_activation_token?: number;
};

// Activation is rAF-deferred; a later activation or a destroy in the same frame
// must abort the earlier build, else the first leaks (orphaned EditorView + DOM
// whose focusout handler no longer matches the live active). Keyed on the
// container, not the widget instance: an edit inside the frame swaps the
// container's widget, and a per-instance counter would let both builds run.
function bump_activation_token(container: TableContainer): number {
  container.__plainmark_activation_token = (container.__plainmark_activation_token ?? 0) + 1;
  return container.__plainmark_activation_token;
}

function set_container_widget(container: HTMLElement, widget: TableWidget): void {
  (container as TableContainer).__plainmark_table_widget = widget;
}

// What each rendered <td> currently shows, so updateDOM re-emits only cells whose source changed (keeps their images alive).
const rendered_cell_keys = new WeakMap<HTMLElement, string>();

function cell_key(row_index: number, col_index: number): string {
  return `${row_index},${col_index}`;
}

function index_cells<T extends { row_index: number; col_index: number }>(
  cells: T[],
): Map<string, T> {
  const index = new Map<string, T>();
  for (const c of cells) index.set(cell_key(c.row_index, c.col_index), c);
  return index;
}

function index_extraction(extraction: TableExtraction | null): Map<string, TableCellNode> | null {
  return extraction ? index_cells([...extraction.header_cells, ...extraction.body_cells]) : null;
}

function widget_from_td(td: HTMLElement): TableWidget | null {
  const container = td.closest('.plainmark-table-block') as TableContainer | null;
  return container?.__plainmark_table_widget ?? null;
}

// Continue the still-held press as a drag-select inside the freshly mounted
// subview. The activating mousedown was preventDefaulted and the subview is
// created a frame later (AC3 rAF), so the browser never armed its native
// drag-select for this gesture — drive it manually until release. Without this,
// click-drag-to-select fails until a second press lands on the live subview.
//
// Leaving the pressed cell hands the gesture to the cell-range selection
// (TBL-I-41): the rectangle between the anchor cell and the cell under the
// pointer highlights, and returning into the anchor cell resumes text selection.
function start_cell_drag_select(
  sub: EditorView,
  anchor: number,
  td: HTMLTableCellElement,
  anchor_cell: CellCoord,
): () => void {
  const end_drag = (): void => {
    document.removeEventListener('mousemove', on_move);
    document.removeEventListener('mouseup', end_drag);
  };
  const on_move = (event: MouseEvent): void => {
    // Electron #17635: a release outside the webview iframe never delivers
    // mouseup here; a button-less move proves the press ended.
    if (event.buttons === 0) {
      end_drag();
      return;
    }
    if (widget_from_td(td)?.extend_range_drag(sub, td, event, anchor_cell)) return;
    const head = sub.posAtCoords({ x: event.clientX, y: event.clientY }, false);
    if (head < 0) return;
    sub.dispatch({ selection: EditorSelection.range(anchor, head) });
  };
  document.addEventListener('mousemove', on_move);
  document.addEventListener('mouseup', end_drag);
  return end_drag;
}

// Rough a-priori row height (16px body × 1.5 line-height + 6px×2 cell padding +
// 1px border ≈ 37px). A fast scrollbar drag skips intermediate content, so the
// measured cache never warms for tables dragged past — this seeds CM6's height
// map from row_count alone; a rendered table replaces it with its real height.
const TABLE_ROW_HEIGHT_PX = 37;

// auto layout re-negotiates every column when one cell's intrinsic width changes — the caret-adjacent marker reveal would move the whole table on entry
function pin_column_widths(table: HTMLTableElement | null): void {
  const header = table?.tHead?.rows[0];
  if (!table || !header || table.querySelector(':scope > colgroup')) return;
  const widths = Array.from(header.cells, (th) => th.getBoundingClientRect().width);
  if (widths.some((w) => w <= 0)) return;
  const colgroup = document.createElement('colgroup');
  for (const width of widths) {
    const col = document.createElement('col');
    col.style.width = `${width}px`;
    colgroup.appendChild(col);
  }
  table.insertBefore(colgroup, table.firstChild);
}

function unpin_column_widths(table: HTMLTableElement | null): void {
  table?.querySelector(':scope > colgroup')?.remove();
}

export class TableWidget extends WidgetType {
  private active: ActiveSubview | null = null;
  // eq() input: a draw whose tree lookup missed must not compare equal to a fresh rebuild, else the empty DOM is reused forever.
  draw_failed = false;

  constructor(
    readonly table: TableInfo,
    readonly math_cache: Map<string, MathResult>,
    readonly image_base: string | null,
    readonly math_fingerprint: string,
    readonly content_signature: string,
    // TBL-R-10: a table below other content carries the paragraph gap as extra
    // widget padding-top (class `plainmark-block-gap-above`); a doc-top table
    // does not. In eq() so an edit that moves the table across the doc-top
    // boundary redraws the widget.
    readonly gap_above: boolean = false,
    // TBL-R-20: inside a quote the widget is a non-block whole-line replace.
    readonly quoted: boolean = false,
  ) {
    super();
  }

  override eq(other: TableWidget): boolean {
    return (
      !this.draw_failed &&
      !other.draw_failed &&
      other.table.from === this.table.from &&
      other.table.row_count === this.table.row_count &&
      other.table.col_count === this.table.col_count &&
      alignment_signature(other.table.alignment) === alignment_signature(this.table.alignment) &&
      other.math_fingerprint === this.math_fingerprint &&
      other.content_signature === this.content_signature &&
      other.gap_above === this.gap_above &&
      other.quoted === this.quoted
    );
  }

  // Off-screen seed for CM6's height map; on-screen tables are still measured.
  override get estimatedHeight(): number {
    const cached = cached_block_height(this.content_signature);
    return cached >= 0 ? cached : this.table.row_count * TABLE_ROW_HEIGHT_PX;
  }

  toDOM(view: EditorView): HTMLElement {
    const container = document.createElement('div');
    container.className = 'plainmark-table-block';
    if (this.gap_above) container.classList.add('plainmark-block-gap-above');
    if (this.quoted) container.classList.add('plainmark-table-quoted');
    container.dataset.tableFrom = String(this.table.from);
    set_container_widget(container, this);
    try {
      const table = document.createElement('table');
      const thead = document.createElement('thead');
      const tbody = document.createElement('tbody');
      table.appendChild(thead);
      table.appendChild(tbody);

      const rows: HTMLTableRowElement[] = [];
      for (let r = 0; r < this.table.row_count; r++) {
        const tr = document.createElement('tr');
        (r === 0 ? thead : tbody).appendChild(tr);
        rows.push(tr);
      }
      const tag = (r: number) => (r === 0 ? 'th' : 'td');

      const extraction = locate_table_extraction(view.state, this.table.from);
      this.draw_failed = !extraction;
      const fresh_index = index_extraction(extraction);
      for (const cell of this.table.cells) {
        const td = document.createElement(tag(cell.row_index)) as HTMLTableCellElement;
        td.dataset.rowIndex = String(cell.row_index);
        td.dataset.colIndex = String(cell.col_index);
        if (cell.cell_from === cell.cell_to) td.dataset.placeholder = 'underfill';
        const align = this.table.alignment[cell.col_index];
        if (align) td.style.textAlign = align;
        this.render_cell_contents(td, view, cell, fresh_index);
        this.bind_cell_focus(td, view, cell);
        this.bind_cell_contextmenu(td, view, cell);
        rows[cell.row_index].appendChild(td);
      }

      container.appendChild(table);
      if (extraction) remember_block_height(this.content_signature, container);
    } catch (reason) {
      this.draw_failed = true;
      log.warn('table widget toDOM failed', {
        from: this.table.from,
        to: this.table.to,
        reason: String(reason),
      });
    }
    return container;
  }

  override updateDOM(dom: HTMLElement, view: EditorView, prev: TableWidget): boolean {
    if (!dom.classList.contains('plainmark-table-block')) return false;
    // dimension change → DOM rows/cols can't be reconciled in place; force CM6 to call toDOM.
    if (
      prev instanceof TableWidget &&
      (prev.table.row_count !== this.table.row_count ||
        prev.table.col_count !== this.table.col_count)
    ) {
      return false;
    }
    // Active state lives on the container's last-bound widget, not on `prev`.
    // When `eq()` returns true between rebuilds (e.g. typing a space whose
    // trimmed cell text matches the previous trimmed cell text), CM6 swaps
    // the widget reference without calling updateDOM, stranding the active
    // state on an intermediate widget. The container's __plainmark_table_widget
    // is only updated by toDOM / updateDOM, so it still points at the widget
    // that owns the active subview. Without this, the active-cell skip below
    // misses, and render_cell_contents wipes the subview DOM.
    const live_widget = (dom as TableContainer).__plainmark_table_widget;
    if (live_widget && live_widget !== this && live_widget.active) {
      this.active = live_widget.active;
      live_widget.active = null;
    } else if (prev instanceof TableWidget && prev.active) {
      this.active = prev.active;
      prev.active = null;
    }
    dom.dataset.tableFrom = String(this.table.from);
    dom.classList.toggle('plainmark-block-gap-above', this.gap_above);
    set_container_widget(dom, this);
    // An edit above the table only shifts table.from: with every cell's text,
    // math, and alignment signature unchanged the DOM is already right, and the
    // cell listeners resolve the live widget at event time, so skip the re-emit.
    if (
      prev instanceof TableWidget &&
      !prev.draw_failed &&
      prev.content_signature === this.content_signature &&
      prev.math_fingerprint === this.math_fingerprint &&
      alignment_signature(prev.table.alignment) === alignment_signature(this.table.alignment)
    ) {
      this.draw_failed = false;
      return true;
    }
    try {
      const extraction = locate_table_extraction(view.state, this.table.from);
      this.draw_failed = !extraction;
      const fresh_index = index_extraction(extraction);
      const cell_index = index_cells(this.table.cells);
      const tds = dom.querySelectorAll<HTMLTableCellElement>('th, td');
      for (const td of Array.from(tds)) {
        const r = Number(td.dataset.rowIndex ?? '-1');
        const c = Number(td.dataset.colIndex ?? '-1');
        const cell = cell_index.get(cell_key(r, c));
        if (!cell) continue;
        if (cell.cell_from === cell.cell_to) td.dataset.placeholder = 'underfill';
        else delete td.dataset.placeholder;
        if (this.active && this.active.row_index === r && this.active.col_index === c) continue;
        const align = this.table.alignment[cell.col_index];
        td.style.textAlign = align ?? '';
        this.render_cell_contents(td, view, cell, fresh_index);
      }
      return true;
    } catch (reason) {
      log.warn('table updateDOM failed', {
        from: this.table.from,
        to: this.table.to,
        reason: String(reason),
      });
      return false;
    }
  }

  override destroy(dom: HTMLElement): void {
    // an eq()-true rebuild swaps the tile's widget without updateDOM, stranding `active` on the container's last-bound widget — resolve the live owner
    const live = (dom as TableContainer).__plainmark_table_widget;
    // invalidate any rAF-deferred activation so it can't mount into detached DOM
    bump_activation_token(dom as TableContainer);
    const owner = this.active ? this : live?.active ? live : null;
    if (!owner?.active) return;
    const { main_view, view: sub } = owner.active;
    owner.active.detach();
    sub.destroy();
    owner.active = null;
    if (get_active_cell_snapshot(main_view)?.sub_view !== sub) return;
    set_active_cell_snapshot(main_view, null);
    main_view.dom.removeAttribute('data-plainmark-cell-active');
  }

  override ignoreEvent(): boolean {
    return false;
  }

  // Resolve a position inside the block-replace to the matching <td>'s rect so
  // drawSelection renders the caret inside the cell instead of CM6's default
  // flatten-to-widget-right-bottom. See `coordsInWidget` in @codemirror/view's
  // tile.ts: a non-null return from this method overrides the flatten path.
  override coordsAt(dom: HTMLElement, pos: number, _side: number): {
    top: number;
    bottom: number;
    left: number;
    right: number;
  } | null {
    const abs_pos = this.table.from + pos;
    const cell = this.table.cells.find(
      (c) => abs_pos >= c.cell_from && abs_pos < c.cell_to,
    );
    if (!cell) return null;
    const td = dom.querySelector(
      `[data-row-index="${cell.row_index}"][data-col-index="${cell.col_index}"]`,
    ) as HTMLElement | null;
    if (!td) return null;
    return td.getBoundingClientRect();
  }

  private render_cell_contents(
    td: HTMLTableCellElement,
    view: EditorView,
    cell: TableCellInfo,
    precomputed?: Map<string, TableCellNode> | null,
  ): void {
    try {
      // Freshly-located, never this.table.cells (stale ranges slice in neighbours' content); loop callers pass one shared index so the doc tree-walk runs once, not per cell.
      const fresh_index =
        precomputed !== undefined
          ? precomputed
          : index_extraction(locate_table_extraction(view.state, this.table.from));
      const fresh = fresh_index?.get(cell_key(cell.row_index, cell.col_index));
      if (fresh) {
        const key = [
          view.state.doc.sliceString(fresh.range_from, fresh.range_to).trim(),
          fresh.cell_node ? fresh.cell_node.name : '',
          this.math_fingerprint,
          this.image_base ?? '',
        ].join('\x00');
        if (rendered_cell_keys.get(td) === key) return;
        rendered_cell_keys.delete(td);
        while (td.firstChild) td.removeChild(td.firstChild);
        if (fresh.cell_node && fresh.cell_node.name === 'TableCell') {
          const fragment = emit_table_cell(
            fresh.cell_node,
            view.state.doc,
            this.math_cache,
            this.image_base,
          );
          td.appendChild(fragment);
        }
        rendered_cell_keys.set(td, key);
      }
      // Empty cells render as zero-height boxes without a line-box anchor; a
      // zero-width space gives the cell one line-height worth of content \u2014
      // also on the failed-lookup path, where a childless fresh <td> would
      // otherwise collapse the row.
      if (!td.hasChildNodes() || td.textContent === '') {
        td.appendChild(document.createTextNode('\u200B'));
      }
    } catch (reason) {
      log.warn('table cell emit failed', {
        from: cell.cell_from,
        to: cell.cell_to,
        reason: String(reason),
      });
    }
  }

  private bind_cell_focus(
    td: HTMLTableCellElement,
    view: EditorView,
    cell: TableCellInfo,
  ): void {
    td.addEventListener('mousedown', (ev) => {
      // look the widget up at event time so updateDOM-driven swaps reach us
      const widget = widget_from_td(td) ?? this;
      const on_active_cell =
        widget.active !== null &&
        widget.active.row_index === cell.row_index &&
        widget.active.col_index === cell.col_index;
      // Shift+click extends a range from the active cell without moving the caret (TBL-I-41).
      if (ev.shiftKey && ev.button === 0 && widget.active) {
        ev.preventDefault();
        const anchor = { row: widget.active.row_index, col: widget.active.col_index };
        const head = { row: cell.row_index, col: cell.col_index };
        widget.set_cell_range(
          on_active_cell ? null : normalize_cell_range(anchor, head),
        );
        return;
      }
      if (on_active_cell) {
        widget.set_cell_range(null);
        return;
      }
      ev.preventDefault();
      widget.activate_cell(td, view, cell.row_index, cell.col_index, {
        x: ev.clientX,
        y: ev.clientY,
      });
    });
  }

  private bind_cell_contextmenu(
    td: HTMLTableCellElement,
    view: EditorView,
    cell: TableCellInfo,
  ): void {
    td.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      const widget = widget_from_td(td) ?? this;
      show_table_context_menu({
        main_view: view,
        table_from: widget.table.from,
        row: cell.row_index,
        col: cell.col_index,
        row_count: widget.table.row_count,
        col_count: widget.table.col_count,
        anchor: { x: ev.clientX, y: ev.clientY },
      });
    });
  }

  activate_cell(
    td: HTMLTableCellElement,
    main_view: EditorView,
    row_index: number,
    col_index: number,
    click_pos?: { x: number; y: number },
    opts?: { immediate?: boolean },
  ): void {
    if (this.active) this.teardown_active(main_view);

    const container = (td.closest('.plainmark-table-block') ?? td) as TableContainer;
    const token = bump_activation_token(container);
    const build = (): void => {
      if (token !== container.__plainmark_activation_token) return;
      if (!td.isConnected) return;
      // an edit landing before the frame swaps the container's widget and may shift table.from — resolve both at build time
      const live = widget_from_td(td) ?? this;
      const range = lookup_cell_range(main_view.state, live.table.from, row_index, col_index);
      if (!range) return;
      // Seed the main selection inside the cell on every activation (click, nav,
      // undo landing, structural re-focus). Selection-only → no undo step
      // (INV-UNDO-1) and no source write (TBL-SP-2). This makes the first
      // in-cell keystroke's history startSelection table-local, so undo restores
      // a caret into the table instead of doc offset 0 (TBL-I-1); and on a focus
      // drop the main caret renders in-cell (TableWidget.coordsAt) rather than at
      // document start. The data-plainmark-cell-active CSS hides the main cursor
      // while the cell is active, so there is no visible double caret.
      main_view.dispatch({
        selection: { anchor: Math.min(range.cell_from, main_view.state.doc.length) },
      });
      const raw = main_view.state.sliceDoc(range.cell_from, range.cell_to);
      const logical = parse_cell_text(raw.trim());

      const subview_container = document.createElement('div');
      subview_container.className = 'plainmark-table-cell-edit';

      const sub = live.build_cell_subview({
        td,
        main_view,
        row_index,
        col_index,
        logical,
        subview_container,
      });

      pin_column_widths(td.closest('table'));
      rendered_cell_keys.delete(td);
      while (td.firstChild) td.removeChild(td.firstChild);
      td.appendChild(subview_container);
      sub.focus();
      // Toggled in lockstep with subview lifecycle; CSS rule in
      // `editor_extensions_core` hides the main view's direct-child
      // `.cm-cursor` while a cell is active (double-caret defense).
      main_view.dom.setAttribute('data-plainmark-cell-active', '');

      let drag_cleanup: (() => void) | null = null;
      if (click_pos) {
        const main_pointer_down =
          main_view.state.field(pointer_down_field, false) ?? false;
        const anchor = this.seed_click_caret(sub, click_pos, main_pointer_down);
        if (main_pointer_down) {
          drag_cleanup = start_cell_drag_select(sub, anchor, td, {
            row: row_index,
            col: col_index,
          });
        }
      }

      // Capture phase, ahead of CM6's own copy/cut on contentDOM: with a range
      // selected the clipboard carries the cells, not the anchor's text (TBL-I-43).
      const clipboard_handler = (ev: ClipboardEvent): void => {
        const widget = widget_from_td(td) ?? this;
        const range = widget.active?.view === sub ? widget.active.range : null;
        if (!range || !ev.clipboardData) return;
        const extraction = locate_table_extraction(main_view.state, widget.table.from);
        if (!extraction) return;
        const rows = range_cells_text(
          build_model_from_extraction(extraction, main_view.state.doc),
          range,
        );
        ev.clipboardData.setData('text/plain', range_to_tsv(rows));
        ev.clipboardData.setData('text/html', range_to_html(rows));
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.type === 'cut') clear_range_cells(main_view, widget.table.from, range, sub);
      };
      subview_container.addEventListener('copy', clipboard_handler, true);
      subview_container.addEventListener('cut', clipboard_handler, true);

      const blur_handler = (): void => {
        setTimeout(() => {
          // look the widget up at callback time so updateDOM-driven swaps reach us
          const widget = widget_from_td(td) ?? this;
          if (!widget.active || widget.active.view !== sub) return;
          if (subview_container.contains(document.activeElement)) return;
          widget.teardown_active(main_view);
        }, 0);
      };
      sub.contentDOM.addEventListener('focusout', blur_handler);

      live.active = {
        view: sub,
        main_view,
        row_index,
        col_index,
        td,
        subview_container,
        range: null,
        detach: () => {
          sub.contentDOM.removeEventListener('focusout', blur_handler);
          subview_container.removeEventListener('copy', clipboard_handler, true);
          subview_container.removeEventListener('cut', clipboard_handler, true);
          drag_cleanup?.();
          unpin_column_widths(td.closest('table'));
        },
      };
      set_active_cell_snapshot(main_view, {
        table_from: live.table.from,
        row: row_index,
        col: col_index,
        sub_view: sub,
      });
    };
    // Pointer activation keeps the AC3 rAF boundary (TBL-I-1; the TBL-I-26 drag machinery depends on mount-a-frame-later); keyboard navigation runs same-task — the deferral there is pure per-hop latency.
    if (opts?.immediate) build();
    else requestAnimationFrame(build);
  }

  private build_cell_subview(args: {
    td: HTMLTableCellElement;
    main_view: EditorView;
    row_index: number;
    col_index: number;
    logical: string;
    subview_container: HTMLElement;
  }): EditorView {
    const { td, main_view, row_index, col_index, logical, subview_container } = args;

    const cell_edit_listener = EditorView.updateListener.of((u) => {
      if (!u.docChanged) return;
      // Skip rebase-driven sync transactions — re-dispatching them on the
      // main view would ping-pong the rebase plugin.
      for (const tr of u.transactions) {
        if (tr.annotation(table_sync_annotation)) return;
      }
      // look the widget up at event time so updateDOM-driven swaps reach us
      const widget = widget_from_td(td) ?? this;
      widget.handle_cell_edit(main_view, sub, row_index, col_index);
    });

    // An edit or a deliberate caret move in the anchor cell dismisses the range;
    // the range machinery's own transactions and the pointer-release effects do not.
    const range_dismiss_listener = EditorView.updateListener.of((u) => {
      const widget = widget_from_td(td) ?? this;
      if (!widget.active?.range) return;
      if (u.transactions.some((tr) => tr.annotation(cell_range_annotation))) return;
      if (u.docChanged || u.transactions.some((tr) => tr.isUserEvent('select'))) {
        widget.set_cell_range(null);
      }
    });

    // resolve table.from at keystroke time — edits above the table shift it without rebuilding the subview's closures
    const live_table_from = (): number => (widget_from_td(td) ?? this).table.from;

    const cell_keymap = keymap.of(
      make_cell_keymap({
        main_view,
        get table_from() {
          return live_table_from();
        },
        get_range: () => (widget_from_td(td) ?? this).active?.range ?? null,
        get_active: () => {
          // look the widget up at event time so updateDOM-driven swaps reach us
          const widget = widget_from_td(td) ?? this;
          if (!widget.active) return null;
          return {
            row_index: widget.active.row_index,
            col_index: widget.active.col_index,
          };
        },
        request_focus: (row, col) => request_cell_focus(main_view, live_table_from(), row, col),
        request_focus_nav: (row, col) =>
          request_cell_focus(main_view, live_table_from(), row, col, { nav: true }),
        teardown_now: () => {
          // look the widget up at event time so updateDOM-driven swaps reach us
          const widget = widget_from_td(td) ?? this;
          if (widget.active) widget.teardown_active(main_view);
        },
      }),
    );

    const sub = new EditorView({
      state: EditorState.create({
        doc: logical,
        // Caret defaults to end-of-cell on activation (mirrors Excel/Sheets
        // Tab-into-cell convention). Click activation refines this below
        // via posAtCoords.
        selection: { anchor: logical.length },
        extensions: build_subview_extensions(main_view.state, [
          Prec.high(cell_keymap),
          cell_edit_listener,
          range_dismiss_listener,
          cell_search_extension(
            searchPanelOpen(main_view.state) ? getSearchQuery(main_view.state) : null,
          ),
        ]),
      }),
      parent: subview_container,
    });
    return sub;
  }

  // Click activation: refine caret to the character nearest the mouse and seed
  // the cell's pointer_state. posAtCoords with `precise: false` falls back to the
  // closest position when the click lands past the text (common for short text in
  // wide cells). Out-of-bounds click returns -1, leaving the default end-of-cell.
  //
  // Cell creation is rAF-deferred from the mousedown, so the cell's pointer_state
  // never saw the activating press; without seeding it, the reveal rule reads
  // pointer_down=false and reveals markers immediately, defeating "reveal on
  // release" for activation clicks. The cell's own document-mouseup listener
  // clears the seeded latch on release. Returns the drag-select anchor.
  private seed_click_caret(
    sub: EditorView,
    click_pos: { x: number; y: number },
    main_pointer_down: boolean,
  ): number {
    const pos = sub.posAtCoords(click_pos, false);
    const valid_pos = pos >= 0 && pos <= sub.state.doc.length;
    if (valid_pos || main_pointer_down) {
      sub.dispatch({
        ...(valid_pos ? { selection: { anchor: pos } } : {}),
        effects: main_pointer_down ? [set_pointer_down.of(true)] : [],
      });
    }
    return valid_pos ? pos : sub.state.doc.length;
  }

  private handle_cell_edit(
    main_view: EditorView,
    sub: EditorView,
    row_index: number,
    col_index: number,
  ): void {
    const cell_text = sub.state.doc.toString();
    dispatch_table_edit(
      main_view,
      this.table.from,
      (model) => set_cell_text(model, row_index, col_index, cell_text),
      'table cell dispatch failed',
    );
  }

  // Reflects the range as `plainmark-table-cell-selected` on each covered cell
  // and `plainmark-table-range-active` on the block; the anchor caret collapses
  // and hides so the highlighted cells read as the one selection (TBL-R-18).
  set_cell_range(range: CellRange | null): void {
    const active = this.active;
    if (!active || same_cell_range(active.range, range)) return;
    active.range = range;
    const container = active.td.closest('.plainmark-table-block');
    if (!container) return;
    for (const cell of Array.from(container.querySelectorAll<HTMLElement>('th, td'))) {
      const r = Number(cell.dataset.rowIndex ?? '-1');
      const c = Number(cell.dataset.colIndex ?? '-1');
      cell.classList.toggle(
        'plainmark-table-cell-selected',
        range !== null && range_contains(range, r, c),
      );
    }
    container.classList.toggle('plainmark-table-range-active', range !== null);
    if (range) {
      const head = active.view.state.selection.main.head;
      active.view.dispatch({
        selection: { anchor: head },
        annotations: [cell_range_annotation.of(true)],
      });
    }
  }

  // True when the held pointer sits in another cell of this table: the range
  // follows it. Back in the anchor cell the range drops and text selection resumes.
  extend_range_drag(
    sub: EditorView,
    td: HTMLTableCellElement,
    point: { clientX: number; clientY: number },
    anchor_cell: CellCoord,
  ): boolean {
    if (this.active?.view !== sub) return false;
    const hit = this.cell_at_point(td, point);
    if (hit && (hit.row !== anchor_cell.row || hit.col !== anchor_cell.col)) {
      this.set_cell_range(normalize_cell_range(anchor_cell, hit));
      return true;
    }
    if (this.active.range) this.set_cell_range(null);
    return false;
  }

  // Row from the pointer's y against the rendered rows, column from its x
  // against the header cells, each clamped to the table's edge; null when the
  // table has no laid-out geometry.
  cell_at_point(td: HTMLTableCellElement, point: { clientX: number; clientY: number }): CellCoord | null {
    const table = td.closest('table');
    const header = table?.tHead?.rows[0];
    if (!table || !header || header.cells.length === 0 || table.rows.length === 0) return null;
    const row_bands = Array.from(table.rows, (tr) => {
      const rect = tr.getBoundingClientRect();
      return { start: rect.top, end: rect.bottom };
    });
    const col_bands = Array.from(header.cells, (th) => {
      const rect = th.getBoundingClientRect();
      return { start: rect.left, end: rect.right };
    });
    if (row_bands.some((b) => b.end <= b.start) || col_bands.some((b) => b.end <= b.start)) {
      return null;
    }
    return {
      row: locate_band(row_bands, point.clientY),
      col: locate_band(col_bands, point.clientX),
    };
  }

  private teardown_active(view: EditorView): void {
    if (!this.active) return;
    this.set_cell_range(null);
    const { view: sub, td, row_index, col_index, detach } = this.active;
    detach();
    sub.destroy();
    this.active = null;
    // a deferred blur teardown can land after another table's cell has claimed the per-view state
    const owns_view_state = get_active_cell_snapshot(view)?.sub_view === sub;
    if (owns_view_state) set_active_cell_snapshot(view, null);
    rendered_cell_keys.delete(td);
    while (td.firstChild) td.removeChild(td.firstChild);
    const cell = this.table.cells.find(
      (cc) => cc.row_index === row_index && cc.col_index === col_index,
    );
    if (cell) this.render_cell_contents(td, view, cell);
    // Re-rendered outside any transaction — let the search highlighter re-paint the cell.
    td.dispatchEvent(new CustomEvent('plainmark-table-cell-rendered', { bubbles: true }));
    if (owns_view_state) view.dom.removeAttribute('data-plainmark-cell-active');
  }
}

// requestMeasure straddles the rebuild — read phase queries the post-rebuild DOM, write phase activates.
// `nav`: keyboard navigation has no pending rebuild, so the measure frame plus
// the AC3 rAF is pure per-hop latency (2+ frames per row while holding an
// arrow key). Activate in a setTimeout(0) task instead — after the key event
// finishes dispatching, same frame — and fall back to the measure straddle if
// the td is not in the DOM after all.
export function request_cell_focus(
  main_view: EditorView,
  table_from: number,
  row: number,
  col: number,
  opts?: { nav?: boolean },
): void {
  const find_td = (): HTMLTableCellElement | null =>
    main_view.dom.querySelector(
      `.plainmark-table-block[data-table-from="${table_from}"] [data-row-index="${row}"][data-col-index="${col}"]`,
    ) as HTMLTableCellElement | null;
  if (opts?.nav) {
    setTimeout(() => {
      const td = find_td();
      const widget = td ? widget_from_td(td) : null;
      if (td && widget) {
        widget.activate_cell(td, main_view, row, col, undefined, { immediate: true });
      } else {
        request_cell_focus(main_view, table_from, row, col);
      }
    }, 0);
    return;
  }
  main_view.requestMeasure({
    read: find_td,
    write: (td) => {
      if (!td) return;
      const widget = widget_from_td(td);
      if (!widget) return;
      widget.activate_cell(td, main_view, row, col);
    },
  });
}

// Bounded to the table's own offset: this sits on the per-keystroke and
// per-hop paths (cell edits, nav guards, activation), where a from-doc-start
// scan is O(document) each call. The bounded iterate visits only the ancestor
// chain at table_from, so the descent rules reach the same node set.
export function locate_table_extraction(
  state: EditorState,
  table_from: number,
): TableExtraction | null {
  let found: TableExtraction | null = null;
  syntaxTree(state).iterate({
    from: table_from,
    to: Math.min(table_from + 1, state.doc.length),
    enter(node) {
      if (found) return false;
      if (node.name === 'Document') return;
      if (node.name === 'Table' && node.from === table_from) {
        try {
          found = extract_table_full(node.node, state.doc);
        } catch {
          // FAIL1: leave found as null; caller skips dispatch.
        }
        return false;
      }
      if (node.node.parent?.name !== 'Document') return false;
      return;
    },
  });
  return found;
}

function build_table_ranges(
  state: EditorState,
  bounds?: OffsetRange,
): Range<Decoration>[] {
  const cache = state.field(math_cache_field, false) ?? new Map<string, MathResult>();
  const image_base = state.field(image_base_field, false) ?? null;
  const ranges: Range<Decoration>[] = [];
  syntaxTree(state).iterate({
    from: bounds?.from,
    to: bounds?.to,
    enter(node) {
      if (node.name === 'Document') return;
      if (node.name === 'Table') {
        try {
          const info = extract_table_info(node.node, state.doc);
          const fingerprint = math_fingerprint_for_range(
            cache,
            state.doc,
            state,
            info.from,
            info.to,
          );
          const csig = content_signature(info.cells, state.doc);
          const quoted = quoted_table_span(state, info);
          // The quote's own first-line logic carries the paragraph gap for a
          // quote-nested table (BQ-R-13) — no widget gap there.
          const gap_above = !quoted && state.doc.lineAt(info.from).number > 1;
          ranges.push(
            Decoration.replace({
              block: !quoted,
              widget: new TableWidget(
                info,
                cache,
                image_base,
                fingerprint,
                csig,
                gap_above,
                quoted !== null,
              ),
            }).range(quoted?.from ?? info.from, quoted?.to ?? info.to),
          );
        } catch (reason) {
          log.warn('table widget skipped', {
            from: node.from,
            to: node.to,
            reason: String(reason),
          });
        }
        return false;
      }
      if (node.node.parent?.name !== 'Document') return false;
      return;
    },
  });
  return ranges;
}

export const table_widgets_field = StateField.define<DecorationSet>({
  create: (state) => RangeSet.of(build_table_ranges(state), true),
  update: (value, tr) => {
    const cache_effect = tr.effects.some((e) => e.is(set_typeset_effect));
    const tree_changed = syntaxTree(tr.startState) !== syntaxTree(tr.state);
    if (!tr.docChanged && !cache_effect && !tree_changed) return value;
    if (tree_rebuilt_unbounded(tr.startState, tr.state, tr.docChanged)) {
      return RangeSet.of(build_table_ranges(tr.state), true);
    }
    let mapped = tr.docChanged ? value.map(tr.changes) : value;
    // RangeSet.map moves ranges only — a widget keeping its pre-edit offsets would miss toDOM's exact-offset tree lookup and render every cell empty. Runs before the region rebuild so every widget here still holds pre-edit offsets.
    if (tr.docChanged) {
      const shifted: Range<Decoration>[] = [];
      const map = (pos: number): number => tr.changes.mapPos(pos);
      // Insertion right at the table start moves it (assoc 1), as the replace range's own mapping does.
      const stale = (widget: TableWidget): boolean =>
        tr.changes.mapPos(widget.table.from, 1) !== widget.table.from;
      mapped.between(0, tr.state.doc.length, (from, to, deco) => {
        const widget = deco.spec.widget;
        if (!(widget instanceof TableWidget) || !stale(widget)) return;
        const info: TableInfo = {
          from: tr.changes.mapPos(widget.table.from, 1),
          to: tr.changes.mapPos(widget.table.to, -1),
          cells: widget.table.cells.map((c) => ({
            ...c,
            cell_from: map(c.cell_from),
            cell_to: map(c.cell_to),
          })),
          row_count: widget.table.row_count,
          col_count: widget.table.col_count,
          alignment: widget.table.alignment,
        };
        shifted.push(
          Decoration.replace({
            block: !widget.quoted,
            widget: new TableWidget(
              info,
              widget.math_cache,
              widget.image_base,
              widget.math_fingerprint,
              widget.content_signature,
              !widget.quoted && tr.state.doc.lineAt(info.from).number > 1,
              widget.quoted,
            ),
          }).range(from, to),
        );
      });
      if (shifted.length) {
        mapped = mapped.update({
          filter: (_from, _to, deco) => {
            const widget = deco.spec.widget;
            return !(widget instanceof TableWidget) || !stale(widget);
          },
          add: shifted,
          sort: true,
        });
      }
    }
    const regions: OffsetRange[] = [];
    if (tr.docChanged) {
      for (const pair of doc_change_regions(tr.startState, tr.state, tr.changes)) {
        regions.push(pair.new_region);
      }
    }
    const growth = frontier_growth(
      tr.startState,
      tr.state,
      tr.docChanged ? tr.changes : null,
    );
    if (growth) regions.push(growth);
    if (cache_effect) {
      // A typeset result can change any table's math fingerprint; existing
      // table spans are few, so rebuild them all (eq() keeps unchanged DOM).
      mapped.between(0, tr.state.doc.length, (from, to) => {
        regions.push({ from, to });
      });
    }
    for (const region of merge_regions(regions)) {
      mapped = mapped.update({
        filter: () => false,
        filterFrom: region.from,
        filterTo: region.to,
        add: build_table_ranges(tr.state, region),
        sort: true,
      });
    }
    return mapped;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const table_theme = EditorView.theme({
  '.plainmark-table-block': {
    // Padding (not margin) so CM6's height map matches the rendered DOM.
    display: 'block',
    overflowX: 'auto',
    width: '100%',
    maxWidth: '100%',
    padding: 'var(--plainmark-table-margin, 0.5em 0)',
  },
  // TBL-R-10: a non-doc-top table stacks the paragraph gap on its own top
  // breathing room. The 0.5em literal mirrors --plainmark-table-margin's
  // default top component (a shorthand var's component can't be referenced).
  '.plainmark-table-block.plainmark-block-gap-above': {
    paddingTop: 'calc(var(--plainmark-paragraph-gap, 0.75em) + 0.5em)',
  },
  // TBL-R-20: inside a quote line the widget is inline content between CM6's
  // zero-width widget-buffer images; as a block it would push each buffer
  // into its own empty line box above and below the table. Inline-block keeps
  // all three on one line box, sized by the table.
  '.plainmark-table-block.plainmark-table-quoted': {
    display: 'inline-block',
    verticalAlign: 'top',
  },
  // The quote line's net-to-zero hanging indent (inline `text-indent:-Npx`,
  // BQ-R-12 / CALL-R-10) would drag an inline-block first child back over the
  // bar; the line holds nothing but the widget, so zero it. `!important`
  // outranks the inline style.
  '.cm-line:has(> .plainmark-table-quoted)': {
    textIndent: '0 !important',
  },
  '.plainmark-table-block table': {
    borderCollapse: 'collapse',
    width: 'var(--plainmark-table-width, 100%)',
    tableLayout: 'var(--plainmark-table-layout, auto)' as 'auto',
  },
  '.plainmark-table-block th, .plainmark-table-block td': {
    border: '1px solid var(--plainmark-table-border-color, var(--vscode-widget-border, currentColor))',
    padding: 'var(--plainmark-table-cell-padding, 6px 13px)',
    minWidth: 'var(--plainmark-table-cell-min-width, 2em)',
    wordBreak: 'var(--plainmark-table-cell-word-break, normal)' as 'normal',
    // break-word (not the inherited `anywhere`) keeps min-content at longest-word
    // width, so auto layout never squeezes a column into mid-word breaks.
    overflowWrap: 'var(--plainmark-table-cell-overflow-wrap, break-word)' as 'break-word',
    verticalAlign: 'top',
  },
  '.plainmark-table-block th': {
    fontWeight: 'var(--plainmark-table-header-weight, 600)',
  },
  // GitHub-style alternating row stripe — CSS on rendered DOM only, no source-byte mutation.
  '.plainmark-table-block tbody tr:nth-child(even)': {
    background:
      'var(--plainmark-table-row-alt-background, color-mix(in srgb, var(--vscode-foreground) 4%, transparent))',
  },
  // A theme's stripe may be opaque (tuned for the editor background); on a
  // quote or callout tint it reads as a hole, so the quoted stripe is always a
  // translucent darkening of the tint instead.
  '.plainmark-table-block.plainmark-table-quoted tbody tr:nth-child(even)': {
    background: 'color-mix(in srgb, currentColor 5%, transparent)',
  },
  '.plainmark-table-block img': {
    maxWidth: '100%',
    height: 'auto',
  },
  '.plainmark-table-block th.plainmark-table-cell-selected, .plainmark-table-block td.plainmark-table-cell-selected':
    {
      background:
        'var(--plainmark-table-cell-selection-background, var(--plainmark-selection-background, color-mix(in srgb, var(--vscode-editor-selectionBackground, rgb(0, 102, 204)) 40%, transparent)))',
    },
  '.plainmark-table-block.plainmark-table-range-active .plainmark-table-cell-edit .cm-cursor': {
    display: 'none',
  },
});

export const table_extension: Extension = [table_widgets_field, table_theme];
