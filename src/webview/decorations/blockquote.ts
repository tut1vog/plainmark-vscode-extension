import { syntaxTree } from '@codemirror/language';
import {
  type ChangeSet,
  type EditorState,
  type Range,
  StateEffect,
  StateField,
} from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import type { SyntaxNode, SyntaxNodeRef } from '@lezer/common';
import { ancestor, count_ancestors } from '../tree_ancestors.js';
import { build_callout_decorations } from './callout.js';
import { detect_callout } from './callout_detect.js';
import type { NodeHandler } from './inline_decorations.js';
import { marker_end_with_space } from './marker_end.js';
import { line_revealed } from './quote_reveal.js';

const MAX_DEPTH = 6;

// BQ-R-12: the measured advance of a single `>` glyph and a single space (px),
// published by the probe ViewPlugin and read by the line-decoration builder (and
// by callout.ts). A line's hanging indent is its prefix advance,
// `gtCount·gt + wsCount·space`, where the counts come from a lexical scan of that
// line's own leading `>`/whitespace run (quote_prefix_counts). Measuring `>` and a
// space SEPARATELY (not the combined `> ` width) is what makes a tight `>text`
// first line not corrupt the metric for every other line. Written as a PER-LINE
// inline `element.style` (Obsidian's mechanism), it lands wrapped rows under the
// first VISIBLE glyph — matching Obsidian / the native preview (BQ-R-12 example).
export interface MarkerMetrics {
  gt: number;
  space: number;
}
const set_marker_metrics = StateEffect.define<MarkerMetrics>();
export const marker_metrics_field = StateField.define<MarkerMetrics>({
  create: () => ({ gt: 0, space: 0 }),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(set_marker_metrics)) return effect.value;
    }
    return value;
  },
});

// The leading `>`/whitespace run of a line, as a count of `>` glyphs and a count
// of whitespace chars — the literal prefix before the first visible content
// glyph. Lexical (not parse-based) so it captures tight markers (`>x`), spaced
// markers (`> x`), nesting (`> > x`), and intentional leading content spaces
// (`>   x`) uniformly: the prefix renders as exactly these glyphs, so its advance
// is gtCount·(`>` advance) + wsCount·(space advance). (Tabs count as one space
// advance each — rare in this position.)
export function quote_prefix_counts(line_text: string): { gt: number; ws: number } {
  let gt = 0;
  let ws = 0;
  for (const ch of line_text) {
    if (ch === '>') gt++;
    else if (ch === ' ' || ch === '\t') ws++;
    else break;
  }
  return { gt, ws };
}

// Enclosing list depth of a quote block (0 at the top level). A quote inside
// another quote keeps quoted geometry regardless of any list between them.
export function list_nest_depth(node: SyntaxNode): number {
  return ancestor(node, 'Blockquote') ? 0 : count_ancestors(node, 'ListItem', 'Blockquote');
}

// Length of the whitespace run before a line's first `>`; 0 on a marker-less
// line. That run is container prefix (list indent + up to three quote-indent
// spaces), never content, so it is display-hidden in both caret states.
export function nest_indent_len(line_text: string): number {
  let i = 0;
  while (i < line_text.length && (line_text[i] === ' ' || line_text[i] === '\t')) i++;
  return i < line_text.length && line_text[i] === '>' ? i : 0;
}

// A widgetless replace (the ordered-list leading-whitespace idiom), not a
// zero-font mark: a tab's advance runs to the block's next tab stop, which a
// zero font on the span does not shrink.
export const hide_nest_indent = Decoration.replace({});

// The nest is a transparent `border-left` (theme), not padding: one rule then
// insets every background layer the quote family paints and the marker bars.
function nested_class(nest: number): string {
  return nest > 0 ? ' plainmark-blockquote-nested' : '';
}
function nest_style(nest: number): string {
  return nest > 0 ? `--plainmark-quote-nest:${nest}` : '';
}

// Keyed `depth:first:nest` — the outermost quote's FIRST line carries
// `plainmark-blockquote-first` so the theme can render its paragraph gap
// (PARA-R-7) as clear space above the block: bottom-anchored tint, bars
// starting below the gap. Interior lines keep the full-box tint.
const depth_line_cache = new Map<string, Decoration>();
function depth_line_decoration(depth: number, first: boolean, nest: number): Decoration {
  const key = `${depth}:${first}:${nest}`;
  let deco = depth_line_cache.get(key);
  if (!deco) {
    deco = Decoration.line({
      class: `plainmark-blockquote plainmark-collapse-adjacent${first ? ' plainmark-blockquote-first' : ''}${nested_class(nest)}`,
      attributes: {
        'data-blockquote-depth': depth.toString(),
        ...(nest > 0 ? { style: nest_style(nest) } : {}),
      },
    });
    depth_line_cache.set(key, deco);
  }
  return deco;
}

// Per-line hanging-indent px: the line's literal `>`/whitespace prefix advance,
// so wrapped rows hang under the first visible glyph.
export function hanging_indent_px(gt_count: number, ws_count: number, metrics: MarkerMetrics): number {
  return Math.round((gt_count * metrics.gt + ws_count * metrics.space) * 100) / 100;
}

// The lexical quote prefix alone: every `>` (with interleaved indent) plus the
// one trailing space that belongs to the last marker. Unlike
// quote_prefix_counts' full run this EXCLUDES list-nesting spaces after the
// prefix — on a list line those are hidden (lists.ts), so they must not be
// counted into the line's indent.
const quote_only_prefix_re = /^(?:[ \t]*>)+[ \t]?/;

// Nesting units a quoted LIST line adds to its hanging indent: the
// ListItem-ancestor count of the ListMark that opens the line's content
// (depth + 1 — one unit for the marker slot itself, one per nesting level), or
// 0 when the line's first content glyph is not a ListMark. The list's own
// depth padding cannot convey this (the quote's inline indent overrides it),
// and the nesting spaces are hidden, so the quote indent carries the units:
// wrapped rows then hang at the item's text column, mirroring an unquoted
// list. The matching FIRST-row step is in-flow marker margin (lists_theme).
function quoted_list_indent_units(state: EditorState, line_from: number, line_text: string): number {
  const m = quote_only_prefix_re.exec(line_text);
  if (!m) return 0;
  let i = m[0].length;
  while (i < line_text.length && (line_text[i] === ' ' || line_text[i] === '\t')) i++;
  if (i >= line_text.length) return 0;
  const node = syntaxTree(state).resolveInner(line_from + i, 1);
  if (node.name !== 'ListMark') return 0;
  let units = 0;
  for (let p = node.parent; p; p = p.parent) {
    if (p.name === 'ListItem') units++;
  }
  return units;
}

// Hanging indent as inline style on the line: `padding-left` pushes content to the
// indent column; the equal negative `text-indent` cancels it for the first row
// (BQ-R-12 net-to-zero origin) so the in-flow transparent `> ` markers + any
// leading content spaces sit before content and the first row's visible glyph
// lands at the SAME column as wrapped continuation rows (which hang at
// padding-left). The net-to-zero pair also pins the per-marker bars: a line
// whose padding and indent did not cancel would paint its bar off-column. On
// a list line the indent adds `units` list-indent steps on top of the prefix
// px (see quoted_list_indent_units). `bar_step` (the measured `> ` advance,
// gt + space) is published as a per-line CSS variable so the widget-line bar
// rules (MATH-E-13 `:has` bars, which have no rendered markers to flow
// against) paint each depth's bar at the SAME x as the per-marker bars of
// neighboring lines; without it the widget line falls back to the em grid
// and its inner bars visibly drift at depth ≥ 2.
// Cached per (depth, px, units, first, bar_step, nest).
const indent_line_cache = new Map<string, Decoration>();
function indent_line_decoration(
  depth: number,
  px: number,
  units: number,
  first: boolean,
  bar_step: number,
  nest: number,
): Decoration {
  const key = `${depth}:${px}:${units}:${first}:${bar_step}:${nest}`;
  let deco = indent_line_cache.get(key);
  if (!deco) {
    const expr =
      units > 0
        ? `calc(${px}px + ${units} * var(--plainmark-list-indent, 1em))`
        : `${px}px`;
    const step = bar_step > 0 ? `--plainmark-quote-bar-step:${bar_step}px;` : '';
    const prefix = nest > 0 ? `${step}${nest_style(nest)};` : step;
    const style =
      units > 0
        ? `${prefix}padding-left:${expr};text-indent:calc(-1 * ${expr})`
        : `${prefix}padding-left:${px}px;text-indent:-${px}px`;
    deco = Decoration.line({
      class: `plainmark-blockquote plainmark-collapse-adjacent${first ? ' plainmark-blockquote-first' : ''}${nested_class(nest)}`,
      attributes: {
        'data-blockquote-depth': depth.toString(),
        style,
      },
    });
    indent_line_cache.set(key, deco);
  }
  return deco;
}

// A mark, not a replace — a line-leading replace widget flickers drawSelection (see headings.ts). Paint-only hide via `.plainmark-quote-marker` keeps the slot's width.
export const hide_marker = Decoration.mark({ class: 'plainmark-quote-marker' });

// Revealed (caret-on-line) blockquote marker: shown as ordinary editable text at
// its NATURAL `> ` width (no fixed-width slot, no CSS rule). The pinned hidden
// slot is one indent wide but the `>` glyph is narrower; pinning the revealed
// marker to that same width too leaves dead space between the glyph and the
// content, and the caret at the marker→content boundary then paints at the glyph
// edge or the content edge depending on arrival direction — one offset, two x.
// Natural width removes the dead space, so the caret is unambiguous. The cost is
// the Obsidian-model reflow: content slides left by depth·(indent − natural) when
// the caret enters a quote line and back when it leaves (BQ-R-11).
const reveal_marker = Decoration.mark({ class: 'plainmark-quote-marker-revealed' });

// Fallback depth for a line that carries no QuoteMark of its own.
function enclosing_quote_depth(state: EditorState, line_from: number): number {
  let depth = 0;
  const cursor = syntaxTree(state).cursorAt(line_from);
  do {
    if (cursor.name === 'Blockquote') depth++;
  } while (cursor.parent());
  return depth;
}

const blockquote_handler: NodeHandler = {
  nodeNames: ['Blockquote'],
  handle(node: SyntaxNodeRef, state: EditorState): Range<Decoration>[] {
    // The outermost quote decorates every descendant line and QuoteMark; an
    // inner quote — direct or through a list item — would duplicate them.
    if (ancestor(node.node, 'Blockquote')) return [];

    const callout_info = detect_callout(state, node.node);
    if (callout_info) return build_callout_decorations(state, node, callout_info);

    const decorations: Range<Decoration>[] = [];

    const metrics = state.field(marker_metrics_field, false) ?? { gt: 0, space: 0 };
    const nest = list_nest_depth(node.node);
    const start_line = state.doc.lineAt(node.from).number;
    const end_line = state.doc.lineAt(node.to).number;

    // One pass hides the markers and counts each line's QuoteMarks (its depth).
    const marks_per_line = new Array<number>(end_line - start_line + 1).fill(0);
    syntaxTree(state).iterate({
      from: node.from,
      to: node.to,
      enter(child) {
        if (child.name === 'QuoteMark') {
          const line = state.doc.lineAt(child.from);
          marks_per_line[line.number - start_line]++;
          const hide_to = marker_end_with_space(state.doc, child.to);
          // Per-line reveal: the active line shows the `>` as editable text, but
          // still in the indent-pinned slot so the content keeps its column.
          const revealed = line_revealed(state, line.from, line.to);
          decorations.push((revealed ? reveal_marker : hide_marker).range(child.from, hide_to));
        }
      },
    });

    for (let i = start_line; i <= end_line; i++) {
      const line = state.doc.line(i);
      const lead = nest_indent_len(line.text);
      // The opening line may put the quote after the item's own list marker
      // (`- > q`); the list handler owns that prefix, so only a pure
      // whitespace run is hidden, and the prefix scan starts at the `>`.
      const quote_col = i === start_line ? node.from - line.from : lead;
      if (lead > 0 && lead === quote_col) {
        decorations.push(hide_nest_indent.range(line.from, line.from + lead));
      }
      const text = line.text.slice(quote_col);
      // Depth (for the bars / data attribute) is parse-based; the indent magnitude
      // is the line's own literal prefix advance (quote_prefix_counts).
      const raw_depth = marks_per_line[i - start_line] || enclosing_quote_depth(state, line.from);
      const clamped = Math.min(Math.max(raw_depth, 1), MAX_DEPTH);
      const list_units = quoted_list_indent_units(state, line.from, line.text);
      // A quoted marker's ancestor count includes the list levels enclosing the
      // quote itself; the border already carries those, so only the levels
      // inside the quote step the hang.
      const units = list_units > 0 ? list_units - nest : 0;
      // List line: count only the quote prefix (nesting spaces are hidden);
      // otherwise the full literal run, including intentional content spaces.
      const counts = quote_prefix_counts(
        list_units > 0 ? (quote_only_prefix_re.exec(text)?.[0] ?? text) : text,
      );
      // Inline measured indent once the probe has run; the class-only decoration
      // (theme em fallback) covers the first frame before measurement. `first`
      // is safe to key on the handled node: the handler only runs for the
      // OUTERMOST Blockquote (nested ones bail above).
      const first = i === start_line;
      const deco =
        metrics.gt > 0
          ? indent_line_decoration(
              clamped,
              hanging_indent_px(counts.gt, counts.ws, metrics),
              units,
              first,
              Math.round((metrics.gt + metrics.space) * 100) / 100,
              nest,
            )
          : depth_line_decoration(clamped, first, nest);
      decorations.push(deco.range(line.from));
    }

    return decorations;
  },
};

export const blockquote_handlers: readonly NodeHandler[] = [blockquote_handler];

function build_blockquote_theme(): Record<string, Record<string, string>> {
  // These em values are the PRE-MEASURE fallback only: the authoritative hanging
  // indent is the per-line inline `padding-left`/`text-indent` (measured marker
  // width, see indent_line_decoration), which outranks this theme rule. This rule
  // just gives the first frame (before the probe runs) a reasonable indent.
  const indent = 'var(--plainmark-blockquote-indent-per-depth, 1em)';
  const bar_color =
    'var(--plainmark-blockquote-border-color, color-mix(in srgb, var(--vscode-foreground) 30%, transparent))';
  const bar_width = 'var(--plainmark-blockquote-border-width, 4px)';
  const padding_y = 'var(--plainmark-blockquote-padding-y, 0.25em)';
  const text_gap = 'var(--plainmark-blockquote-text-gap, 0.5em)';
  const gap = 'var(--plainmark-paragraph-gap, 0.75em)';
  const tint =
    'var(--plainmark-blockquote-background, color-mix(in srgb, var(--vscode-foreground) 5%, transparent))';

  const rules: Record<string, Record<string, string>> = {
    '.plainmark-blockquote': {
      color:
        'var(--plainmark-blockquote-color, color-mix(in srgb, var(--vscode-foreground, currentColor) 70%, transparent))',
      'background-color': tint,
      'font-style': 'var(--plainmark-blockquote-style, normal)' as 'normal',
      // Containing block for the per-marker bars: anchoring them to the LINE (not
      // the inline marker, whose box is one visual row) lets each bar span the
      // line's full wrapped height, so the bar stays continuous when a paragraph
      // wraps (BQ-R-5). Per-marker x is preserved via the bar's static position.
      position: 'relative',
    },
    // Marker hide for the off-caret-line `>` (Obsidian's mechanism): paint the
    // glyph transparent rather than collapsing or `visibility:hidden`-ing it. The
    // glyph keeps its full natural inline box in BOTH states (hidden=transparent,
    // revealed=normal), so revealing on caret-enter reflows NOTHING and the glyph
    // fills its own box with no dead space — the caret is associativity-stable at
    // the marker→content boundary. `color:transparent` (not `visibility:hidden`)
    // keeps the text rects measurable so `coordsAtPos` stays correct.
    '.plainmark-quote-marker': {
      color: 'transparent',
    },
    // The highlighter meta-tags `>` like other markdown marks, so chrome that
    // scopes token colors (fenced code, CBLK-R-11) repaints the hidden marker;
    // doubled class outranks those (0,2,0) scoped rules.
    '.plainmark-quote-marker.plainmark-quote-marker [class*="plainmark-syntax-"]': {
      color: 'transparent',
    },
    // DIRECT-child text-indent reset: Chromium leaks the line's negative indent into inline-flex children, collapsing their gap (Firefox#1682380); a descendant `*` reset would also kill the block's first-line hang.
    '.plainmark-blockquote > *': {
      'text-indent': '0',
    },
    // List-nested quote: one indent unit per enclosing list level, carried as
    // a transparent border so tint, gap gradient and marker bars all inset
    // together. Horizontal-only (height-map-safe).
    '.plainmark-blockquote-nested': {
      'border-left':
        'calc(var(--plainmark-quote-nest, 0) * var(--plainmark-list-indent, 1em)) solid transparent',
      'background-clip': 'padding-box',
    },
    // Each `>` marker draws its own nesting bar (Obsidian's mechanism), instead
    // of the line painting bars at a fixed k·indent grid. The bar's containing
    // block is the LINE (`.plainmark-blockquote` is `position: relative`); the
    // marker itself stays unpositioned so its `::before` is laid out against the
    // line and can span the line's full wrapped height. Horizontal placement
    // comes from the bar's STATIC position (no `left`/`right`): the `::before`
    // would flow at its marker's left edge, so each depth's bar lands at that
    // marker's natural x — bars track the content step at every depth with a
    // constant gap, no fixed-em assumption, no runtime measurement. Scoped to
    // `.plainmark-blockquote` so callout accents (their own chrome) are untouched.
    '.plainmark-blockquote .plainmark-quote-marker::before, .plainmark-blockquote .plainmark-quote-marker-revealed::before':
      {
        content: '""',
        position: 'absolute',
        // Span the line's full box (padding included) and no further — Obsidian's
        // `app.css` does the same (`.cm-blockquote-border::before { top:0; bottom:0 }`).
        // Adjacent blockquote line boxes are flush (the collapse-adjacent rule zeroes
        // the inter-line padding), so the bars meet without overlapping; overshooting
        // past the box would poke past the background and double up the translucent
        // border colour into darker bands at every line boundary.
        top: '0',
        bottom: '0',
        'border-left': `${bar_width} solid ${bar_color}`,
        'pointer-events': 'none',
      },
  };

  for (let n = 1; n <= MAX_DEPTH; n++) {
    // Hanging indent nets content to body-x: text-indent cancels the full
    // padding-left so the first line of every depth starts at the editor's
    // content-left (where CM6 drawSelection derives its single leftSide from the
    // first visible .cm-line), keeping the selection highlight aligned with the
    // text. Wrapped continuation lines hang to the padded column. Depth is
    // conveyed by the per-marker bars (above), not by stepping the content right
    // (SHELL-X-9). Horizontal-only.
    const indent_expr = `${n - 1} * ${indent} + ${text_gap}`;
    rules[`.plainmark-blockquote[data-blockquote-depth="${n}"]:not(.plainmark-callout)`] = {
      'padding-left': `calc(${indent_expr})`,
      'text-indent': `calc(-1 * (${indent_expr}))`,
      'padding-top': padding_y,
      'padding-bottom': padding_y,
    };
  }

  // A quote line whose content is a quote-nested math or table widget
  // (MATH-E-13, TBL-R-20) has its `>` markers inside the replaced range — the per-marker bars above
  // cannot draw. The LINE's own ::before carries the bars instead, one per
  // depth, stepped by `--plainmark-quote-bar-step` — the measured `> `
  // advance the line decoration publishes (indent_line_decoration) — so each
  // bar lands at the SAME x as neighboring lines' per-marker bars; the em
  // grid is only the pre-measure fallback. `:has()` is supported by both
  // hosts (Electron / evergreen browsers).
  // One rule per widget class: style-mod splits selectors on commas, which
  // would cut a `:has(a, b)` list in two.
  const bar_step = `var(--plainmark-quote-bar-step, ${indent})`;
  const widget_classes = ['plainmark-math-block', 'plainmark-table-block'];
  for (let n = 1; n <= MAX_DEPTH; n++) {
    for (const cls of widget_classes) {
      rules[`.plainmark-blockquote[data-blockquote-depth="${n}"]:has(> .${cls})::before`] = {
        content: '""',
        position: 'absolute',
        top: '0',
        bottom: '0',
        left: '0',
        width: `calc(${n - 1} * ${bar_step} + ${bar_width})`,
        background: `repeating-linear-gradient(to right, ${bar_color} 0, ${bar_color} ${bar_width}, transparent ${bar_width}, transparent ${bar_step})`,
        'pointer-events': 'none',
      };
    }
  }
  // First-line paragraph gap (PARA-R-7): the widget-line bar starts below the
  // clear gap, mirroring the per-marker rule further down.
  for (const cls of widget_classes) {
    rules[`.plainmark-blockquote-first.plainmark-paragraph-gap:has(> .${cls})::before`] = {
      top: gap,
    };
  }

  // PARA-R-7: the outermost quote's first line carries the paragraph gap ABOVE
  // the block. Because .cm-line padding sits inside the background (and margins
  // are banned by the height-map rule), the gap must not paint as a tinted
  // band: the tint moves from background-color to a bottom-anchored gradient
  // that stops short of the gap, and the per-marker bars start below it. The
  // quote's own padding-y stays stacked UNDER the gap so the block box keeps
  // its symmetric breathing room (0.75em clear + 0.25em tinted).
  // (0,5,0) — must beat the tripled gap rule (0,4,0) for padding-top and the
  // per-depth rule (0,3,0) for padding-top, independent of source order.
  rules['.cm-line.cm-line.plainmark-blockquote.plainmark-blockquote-first.plainmark-paragraph-gap'] =
    {
      'padding-top': `calc(${gap} + ${padding_y})`,
      'background-color': 'transparent',
      'background-image': `linear-gradient(${tint}, ${tint})`,
      'background-size': `100% calc(100% - ${gap})`,
      'background-position': '0 bottom',
      'background-repeat': 'no-repeat',
    };
  // Quoted code shades the tint behind it instead of painting the theme's
  // code background, which may be opaque (tuned for the editor background) and
  // would sit on the quote tint as a foreign slab (CBLK-E-8). (0,2,0) beats the
  // fence rule's (0,1,0); size/position carry over from it.
  const code_bg = 'color-mix(in srgb, currentColor 7%, transparent)';
  rules['.plainmark-blockquote.plainmark-fenced-code'] = {
    'background-image': `linear-gradient(${code_bg}, ${code_bg})`,
  };
  // A quote-first FENCE header loses its code shade to the repaint above,
  // reading as the ``` line sitting outside the block — restack the shade over
  // the quote tint at (0,6,0); size/position/repeat carry over from the (0,5,0)
  // rule. currentColor fallback keeps the layer list valid if
  // --vscode-foreground is absent (one failed var() voids the whole
  // background-image).
  const quote_layer =
    'var(--plainmark-blockquote-background, color-mix(in srgb, var(--vscode-foreground, currentColor) 5%, transparent))';
  rules[
    '.cm-line.cm-line.plainmark-blockquote.plainmark-blockquote-first.plainmark-paragraph-gap.plainmark-fenced-code-header'
  ] = {
    'background-image': `linear-gradient(${code_bg}, ${code_bg}), linear-gradient(${quote_layer}, ${quote_layer})`,
  };
  rules[
    '.plainmark-blockquote-first.plainmark-paragraph-gap .plainmark-quote-marker::before, .plainmark-blockquote-first.plainmark-paragraph-gap .plainmark-quote-marker-revealed::before'
  ] = {
    // Bars meet the tint edge exactly — top:0 would poke into the clear gap.
    top: gap,
  };

  return rules;
}

const blockquote_theme = EditorView.theme(build_blockquote_theme());

// True when this transaction inserted text containing a `>` byte — the keystroke
// (or paste) that can turn a line into a blockquote and add its padding-left.
export function changes_insert_quote_mark(changes: ChangeSet): boolean {
  let found = false;
  changes.iterChanges(
    (_from_a: number, _to_a: number, _from_b: number, _to_b: number, inserted) => {
      if (!found && inserted.length > 0 && inserted.toString().includes('>')) found = true;
    },
  );
  return found;
}

// True when the caret's line now begins with a `>` marker (leading whitespace
// allowed) — i.e. the caret sits on a freshly-formed quote line.
export function caret_on_quote_line(state: EditorState): boolean {
  const line = state.doc.lineAt(state.selection.main.head);
  return /^[ \t]*>/.test(line.text);
}

// When typing `>` turns the caret's line into a blockquote, the SAME
// transaction adds the line's `padding-left` chrome AND moves the caret onto it.
// CM6's drawSelection measures the caret in that update's rAF, but Chromium's
// webview sometimes commits the new padding a frame later, so the caret paints
// at the pre-padding x (left of the `>`) ~1-in-2 times. A no-op selection
// re-dispatch on the NEXT frame forces drawSelection to re-measure after the
// layout settles. Render-only (no doc change, no undo step). Gated to the
// plain→quote transition so ordinary typing inside a quote doesn't re-dispatch.
// Community-confirmed fallback for the Chromium-webview layout-commit race.
const blockquote_caret_remeasure = ViewPlugin.fromClass(
  class {
    update(update: ViewUpdate): void {
      if (!update.docChanged || !update.selectionSet) return;
      if (!changes_insert_quote_mark(update.changes)) return;
      if (!caret_on_quote_line(update.state)) return;
      const { view } = update;
      requestAnimationFrame(() => {
        if (!view.dom.isConnected) return;
        view.dispatch({ selection: view.state.selection });
      });
    }
  },
);

// BQ-R-12: the per-line indent is `gtCount·gt + wsCount·space`, so the probe needs
// just two font metrics — one `>` glyph's advance and one space's advance —
// measured from caret geometry (coordsAtPos). They are measured INDEPENDENTLY: the
// `>` from any QuoteMark, the space from the first ` ` at/after that marker on its
// line (its trailing space, or the first inter-word space). Measuring them apart is
// what stops a tight `>text` first line — whose marker has no trailing space — from
// poisoning the metric (which previously zeroed the space advance for every line).

// True when the marker position maps to a literal `>` text node in the DOM.
// A QuoteMark covered by a replace decoration (the quote-nested math widget,
// MATH-E-13) maps to the widget element instead, and coordsAtPos across it
// returns the WIDGET's box edges — the probe would record the widget's full
// width as the "glyph advance", the line's padding-left would swallow the
// content box, and the widget would lay out at width 0 (invisible math, no
// quote chrome). Only text-backed markers are measurable.
function marker_is_text(view: EditorView, from: number): boolean {
  const dom = view.domAtPos(from);
  if (dom.node.nodeType !== Node.TEXT_NODE) return false;
  const text = (dom.node as Text).data;
  return text.charAt(dom.offset) === '>' || text.charAt(Math.max(0, dom.offset - 1)) === '>';
}

// The text-backed `>` markers in the viewport, in document order: `from`/`gt_to`
// bound the `>` glyph; markers hidden inside replaced ranges are skipped.
function visible_quote_marks(view: EditorView): { from: number; gt_to: number }[] {
  const tree = syntaxTree(view.state);
  const found: { from: number; gt_to: number }[] = [];
  for (const { from: vf, to: vt } of view.visibleRanges) {
    tree.iterate({
      from: vf,
      to: vt,
      enter(node) {
        if (node.name === 'QuoteMark') {
          if (marker_is_text(view, node.from)) found.push({ from: node.from, gt_to: node.to });
          return false;
        }
        return undefined;
      },
    });
  }
  return found;
}

// Null when the marker has no usable box: a zero advance (not yet painted, or a
// glyph another construct's chrome collapsed) or one wide enough to have
// straddled a widget or wrapped-row boundary — poisoned, so the caller moves on
// to the next marker (BQ-R-15) rather than letting it become every quote line's
// padding-left. A `>` glyph or space advance is at most a few character widths.
function measure_marker(
  view: EditorView,
  qm: { from: number; gt_to: number },
): MarkerMetrics | null {
  const x0 = view.coordsAtPos(qm.from);
  const x1 = view.coordsAtPos(qm.gt_to);
  if (!x0 || !x1) return null;
  const max_advance = view.defaultCharacterWidth * 4;
  const gt = x1.left - x0.left;
  if (gt <= 0 || gt > max_advance) return null;
  const line = view.state.doc.lineAt(qm.from);
  const space_idx = line.text.indexOf(' ', qm.gt_to - line.from);
  let space = 0;
  if (space_idx >= 0) {
    const sp = line.from + space_idx;
    const a = view.coordsAtPos(sp);
    const b = view.coordsAtPos(sp + 1);
    if (a && b) space = b.left - a.left;
    if (space < 0 || space > max_advance) space = 0;
  }
  return { gt, space };
}

// Frames the probe keeps retrying a visible marker's zero measurement before
// giving up — covers a slow first paint without busy-looping on a collapsed one.
const MAX_MARKER_MEASURE_RETRIES = 10;

const blockquote_marker_width_probe = ViewPlugin.fromClass(
  class {
    private metrics: MarkerMetrics = { gt: 0, space: 0 };
    constructor(view: EditorView) {
      this.measure(view);
    }
    update(update: ViewUpdate): void {
      // Re-measure on font/zoom change (geometryChanged) and once a marker first
      // appears or scrolls in while still unmeasured.
      if (
        update.geometryChanged ||
        (this.metrics.gt === 0 && (update.docChanged || update.viewportChanged))
      ) {
        this.measure(update.view);
      }
    }
    private measure(view: EditorView, attempts = MAX_MARKER_MEASURE_RETRIES): void {
      view.requestMeasure({
        read: (): MarkerMetrics | null => {
          const marks = visible_quote_marks(view);
          // No marker in view: nothing to wait for — a later scroll-in or edit re-triggers.
          if (marks.length === 0) return null;
          for (const qm of marks) {
            const m = measure_marker(view, qm);
            if (m) return m;
          }
          return { gt: 0, space: 0 };
        },
        write: (m: MarkerMetrics | null) => {
          if (!m) return;
          if (m.gt <= 0) {
            // The marker has no rendered box yet (first-paint race) — retry next
            // frame so the indent lands on its own. Without this the line sticks
            // on the em fallback (a visibly mis-hung continuation row) until some
            // later geometry/doc change happens to re-trigger a measure.
            if (attempts > 0) {
              requestAnimationFrame(() => {
                if (view.dom.isConnected) this.measure(view, attempts - 1);
              });
            }
            return;
          }
          if (
            Math.abs(m.gt - this.metrics.gt) > 0.5 ||
            Math.abs(m.space - this.metrics.space) > 0.5
          ) {
            this.metrics = m;
            // Dispatch off the measure phase (no update-in-progress reentrancy).
            requestAnimationFrame(() => {
              if (view.dom.isConnected) {
                view.dispatch({ effects: set_marker_metrics.of(m) });
              }
            });
          }
        },
      });
    }
  },
);

// Consumed by inline_bundle.ts as the shared plugin's extra_rebuild.
export const marker_metrics_changed = (update: ViewUpdate): boolean =>
  update.startState.field(marker_metrics_field) !== update.state.field(marker_metrics_field);

export const blockquote_extension = [
  marker_metrics_field,
  blockquote_caret_remeasure,
  blockquote_marker_width_probe,
  blockquote_theme,
];
