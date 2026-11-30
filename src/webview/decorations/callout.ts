import { syntaxTree } from '@codemirror/language';
import { type EditorState, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import type { SyntaxNodeRef } from '@lezer/common';
import {
  hanging_indent_px,
  hide_marker,
  hide_nest_indent,
  list_nest_depth,
  marker_metrics_field,
  nest_indent_len,
  quote_prefix_counts,
} from './blockquote.js';
import {
  type CalloutInfo,
  type CalloutType,
  synthesize_title,
} from './callout_detect.js';
import { toggle_callout_fold } from './callout_fold.js';
import { ICON_SVG_BY_TYPE } from './callout_icons.js';
import { marker_end_with_space } from './marker_end.js';
import { line_revealed } from './quote_reveal.js';

class CalloutTitleWidget extends WidgetType {
  constructor(readonly info: CalloutInfo) {
    super();
  }

  override eq(other: CalloutTitleWidget): boolean {
    return (
      other.info.type === this.info.type &&
      other.info.title === this.info.title &&
      other.info.fold === this.info.fold &&
      other.info.raw_type === this.info.raw_type
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const root = document.createElement('span');
    root.className = 'plainmark-callout-title';

    const icon = document.createElement('span');
    icon.className = 'plainmark-callout-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = ICON_SVG_BY_TYPE[this.info.type] ?? ICON_SVG_BY_TYPE.unknown;
    root.appendChild(icon);

    const label = document.createElement('span');
    label.className = 'plainmark-callout-title-text';
    label.textContent = synthesize_title(this.info);
    root.appendChild(label);

    if (this.info.fold !== null) {
      const chev = document.createElement('span');
      chev.className = 'plainmark-callout-fold-marker';
      chev.setAttribute('role', 'button');
      chev.setAttribute('aria-label', 'Toggle callout body');
      chev.setAttribute('title', 'Collapse or expand');
      // One glyph; the folded header's class rotates it (CALL-R-8).
      chev.textContent = '▾';
      // mousedown is swallowed so the press neither moves the caret onto the
      // header (which would drop this widget) nor starts a drag selection.
      chev.addEventListener('mousedown', (event) => event.preventDefault());
      chev.addEventListener('click', (event) => {
        event.preventDefault();
        toggle_callout_fold(view, view.posAtDOM(root));
      });
      root.appendChild(chev);
    }
    return root;
  }

  override ignoreEvent(event: Event): boolean {
    const target = event.target;
    return target instanceof Element && target.closest('.plainmark-callout-fold-marker') !== null;
  }
}

export function build_callout_decorations(
  state: EditorState,
  node: SyntaxNodeRef,
  info: CalloutInfo,
): Range<Decoration>[] {
  const decorations: Range<Decoration>[] = [];

  const start_line_no = state.doc.lineAt(node.from).number;
  const end_line_no = state.doc.lineAt(node.to).number;
  const header_label = synthesize_title(info);

  // Per-line measured hanging indent (CALL-R-10 / BQ-R-12): a callout is always
  // depth 1 (CALL-E-6), so each line's indent is one marker advance plus that
  // line's own leading content whitespace — wrapped body rows then hang under the
  // first visible glyph (matching Obsidian / the native preview), and the body-x
  // matches a depth-1 quote's. Inline so it outranks the theme's `text_gap`
  // pre-measure fallback.
  const metrics = state.field(marker_metrics_field, false) ?? { gt: 0, space: 0 };
  const indent_style = (line_text: string): string | undefined => {
    if (metrics.gt <= 0) return undefined;
    const counts = quote_prefix_counts(line_text);
    const px = hanging_indent_px(counts.gt, counts.ws, metrics);
    return `padding-left:${px}px;text-indent:-${px}px`;
  };

  // Outer bottom padding lives on the last line so it mirrors the header's
  // top padding — keeps the callout box vertically symmetric like a blockquote.
  const last_line_deco = Decoration.line({ class: 'plainmark-callout-last' });

  const header_line = state.doc.line(start_line_no);
  const header_revealed = line_revealed(state, header_line.from, header_line.to);
  // `>  [!NOTE]`: whitespace between the hidden `> ` and the marker is prefix, not title — the widget swallows it and it adds no indent (CALL-E-4).
  const last_gt = header_line.text.lastIndexOf('>', info.marker_from - header_line.from);
  const title_from = Math.min(
    marker_end_with_space(state.doc, header_line.from + last_gt + 1),
    info.marker_from,
  );

  // Same list-nesting model as a plain quote: the enclosing list depth rides a
  // transparent border (theme) and the container indent before `>` is hidden.
  const nest = list_nest_depth(node.node);
  const nested_class = nest > 0 ? ' plainmark-callout-nested' : '';
  const nest_style = nest > 0 ? `--plainmark-quote-nest:${nest}` : '';

  for (let i = start_line_no; i <= end_line_no; i++) {
    const line = state.doc.line(i);
    const lead = nest_indent_len(line.text);
    // Opening line: a list marker may precede the `>` (`- > [!NOTE]`); the
    // list handler owns it, so only a pure whitespace run is hidden here.
    const quote_col = i === start_line_no ? node.from - line.from : lead;
    if (lead > 0 && lead === quote_col) {
      decorations.push(hide_nest_indent.range(line.from, line.from + lead));
    }
    const prefix_text =
      i === start_line_no && !header_revealed
        ? line.text.slice(quote_col, title_from - line.from)
        : line.text.slice(quote_col);
    const style_parts = [nest_style, indent_style(prefix_text) ?? ''].filter(Boolean);
    const style = style_parts.length > 0 ? style_parts.join(';') : undefined;
    // aria-label on Decoration.line (vs aria-labelledby + per-toDOM id) — the line element is rebuilt independently of the widget; carrying a static label string is simpler than threading an id between two passes.
    const deco =
      i === start_line_no
        ? Decoration.line({
            class: `plainmark-callout plainmark-callout-header${nested_class}`,
            attributes: {
              'data-callout-type': info.type,
              'data-callout-fold': info.fold ?? '',
              role: 'note',
              'aria-label': header_label,
              ...(style ? { style } : {}),
            },
          })
        : Decoration.line({
            class: `plainmark-callout plainmark-callout-body${nested_class}`,
            attributes: {
              'data-callout-type': info.type,
              ...(style ? { style } : {}),
            },
          });
    decorations.push(deco.range(line.from));
    if (i === end_line_no) decorations.push(last_line_deco.range(line.from));
  }

  // Per-line reveal: the title widget is dropped only when the caret is on
  // the header line, where the raw `> [!TYPE] title` bytes show for editing.
  // Caret on a body line or outside the callout keeps the widget rendered. A
  // top-of-doc callout with the caret at offset 0 on mount shows raw header
  // source (accepted; CALL-I-1).
  if (!header_revealed) {
    decorations.push(
      Decoration.replace({ widget: new CalloutTitleWidget(info) }).range(
        title_from,
        info.marker_to,
      ),
    );
  }

  // Per-line `>` hide: skip the active line so its marker shows as editable
  // text (inherited BQ-R-2).
  syntaxTree(state).iterate({
    from: node.from,
    to: node.to,
    enter(child) {
      if (child.name === 'QuoteMark') {
        const line = state.doc.lineAt(child.from);
        if (line_revealed(state, line.from, line.to)) return;
        decorations.push(
          hide_marker.range(child.from, marker_end_with_space(state.doc, child.to)),
        );
      }
    },
  });

  return decorations;
}

function build_callout_theme(): Record<string, Record<string, string>> {
  const padding_x = 'var(--plainmark-callout-padding-x, 1em)';
  const padding_y = 'var(--plainmark-callout-padding-y, 0.5em)';
  const margin_x = 'var(--plainmark-callout-margin-x, 0px)';
  const title_weight = 'var(--plainmark-callout-title-weight, 500)';
  const title_size = 'var(--plainmark-callout-title-size, 1em)';
  const title_padding_bottom =
    'var(--plainmark-callout-title-padding-bottom, 0.25em)';
  const border_width = 'var(--plainmark-callout-border-width, 4px)';
  // Content hugs the accent bar by the same small gap a blockquote uses, so
  // callout and blockquote text align on the same x; defaults to the blockquote
  // gap but stays independently themable.
  const text_gap =
    'var(--plainmark-callout-text-gap, var(--plainmark-blockquote-text-gap, 0.5em))';

  // Total left padding on the .cm-line: outer gap + text gap (bar overlaps the
  // gap, drawn via background-image gradient at offset `margin_x`, not
  // border-left, so it can be inset from the editor edge — same pattern as
  // the blockquote multi-bar). Margin on .cm-line is forbidden per the
  // height-map rule, so gap lives inside padding-left.
  const total_pad_left = `calc(${margin_x} + ${text_gap})`;

  // Hanging indent nets content to body-x: text-indent cancels the full
  // padding-left so each callout line's first line starts at the editor's
  // content-left — where CM6 drawSelection derives its single leftSide — so the
  // selection highlight aligns with the text (SHELL-X-9). The accent bar sits at
  // margin_x over the hidden `>` marker slot, so the title widget / body text
  // still clear it. Horizontal-only.
  const rules: Record<string, Record<string, string>> = {
    '.plainmark-callout': {
      'padding-left': total_pad_left,
      'text-indent': `calc(-1 * (${margin_x} + ${text_gap}))`,
      'padding-right': padding_x,
    },
    '.plainmark-callout-header': {
      'padding-top': padding_y,
      'padding-bottom': title_padding_bottom,
      'font-weight': title_weight as 'bold',
      'font-size': title_size,
    },
    '.plainmark-callout-body': {
      'padding-top': '0',
      'padding-bottom': '0',
    },
    // Single-class selector, declared after -header / -body so source order
    // wins the specificity tie and the outer bottom padding is restored.
    '.plainmark-callout-last': {
      'padding-bottom': padding_y,
    },
    // A folded callout hides its last line, so the header carries that padding.
    '.plainmark-callout-folded': {
      'padding-bottom': padding_y,
    },
    // DIRECT-child text-indent reset: Chromium leaks the line's negative indent into the inline-flex title, collapsing its icon/label gap (Firefox#1682380); a descendant `*` reset would also kill the body's first-line hang.
    '.plainmark-callout > *': {
      'text-indent': '0',
    },
    // List-nested callout: the enclosing list depth rides a transparent border,
    // so both gradient layers (positioned in the padding box) inset with it.
    '.plainmark-callout-nested': {
      'border-left':
        'calc(var(--plainmark-quote-nest, 0) * var(--plainmark-list-indent, 1em)) solid transparent',
      'background-clip': 'padding-box',
    },
    '.plainmark-callout-title': {
      display: 'inline-flex',
      'align-items': 'center',
      gap: '0.5em',
    },
    '.plainmark-callout-icon': {
      display: 'inline-flex',
      'align-items': 'center',
    },
    '.plainmark-callout-fold-marker': {
      'margin-left': '0.25em',
      opacity: '0.6',
      cursor: 'pointer',
      display: 'inline-block',
      transition: 'transform 120ms ease',
    },
    '.plainmark-callout-fold-marker:hover': {
      opacity: '1',
    },
    '.plainmark-callout-folded .plainmark-callout-fold-marker': {
      transform: 'rotate(-90deg)',
    },
    // PARA-R-7: a callout header (the block's first line) carries the
    // paragraph gap above the box. The gap stacks on the header's own
    // padding-y ((0,5,0) so it beats the tripled paragraph-gap rule at
    // (0,4,0) independent of source order); both background layers (accent
    // bar + tint, per-type rules below) anchor to the box bottom and stop
    // short of the gap so it renders as clear space, not accent-tinted band.
    '.cm-line.cm-line.plainmark-callout.plainmark-callout-header.plainmark-paragraph-gap': {
      'padding-top': `calc(var(--plainmark-paragraph-gap, 0.75em) + ${padding_y})`,
    },
    // Geometry only — layer images stay with the per-type rules; sizes and
    // positions are type-independent. (0,3,0) beats the per-type (0,2,0).
    '.cm-line.plainmark-callout-header.plainmark-paragraph-gap': {
      'background-size': `${border_width} calc(100% - var(--plainmark-paragraph-gap, 0.75em)), calc(100% - ${margin_x}) calc(100% - var(--plainmark-paragraph-gap, 0.75em))`,
      'background-position': `${margin_x} bottom, ${margin_x} bottom`,
    },
  };

  // Quoted code shades the tint behind it instead of painting the theme's code
  // background, which may be opaque (tuned for the editor background) and would
  // sit on the quote tint as a foreign slab. currentColor keeps the shade a
  // contrast step in light and dark themes alike.
  const code_bg = 'color-mix(in srgb, currentColor 7%, transparent)';

  const chart_color_by_type: Record<CalloutType, string> = {
    note: 'var(--vscode-charts-blue, #4dafff)',
    tip: 'var(--vscode-charts-green, #89d185)',
    important: 'var(--vscode-charts-purple, #b180d7)',
    warning: 'var(--vscode-charts-yellow, #cca700)',
    caution: 'var(--vscode-charts-red, #f48771)',
    unknown: 'var(--vscode-descriptionForeground, currentColor)',
  };

  for (const type of [
    'note',
    'tip',
    'important',
    'warning',
    'caution',
    'unknown',
  ] as const) {
    const color_var = `var(--plainmark-callout-${type}-color, ${chart_color_by_type[type]})`;
    const border_color = `var(--plainmark-callout-${type}-border-color, ${color_var})`;
    const bg = `var(--plainmark-callout-${type}-background, color-mix(in srgb, ${color_var} 10%, transparent))`;
    const title_color = `var(--plainmark-callout-${type}-title-color, ${color_var})`;

    // Two stacked linear-gradient layers: bar at `margin_x`, bg tint covering
    // everything from `margin_x` to the right edge. Layered order: bar over bg.
    const bar_grad = `linear-gradient(${border_color}, ${border_color})`;
    const bg_grad = `linear-gradient(${bg}, ${bg})`;
    const bar_size = `${border_width} 100%`;
    const bg_size = `calc(100% - ${margin_x}) 100%`;
    const bar_pos = `${margin_x} 0`;
    const bg_pos = `${margin_x} 0`;
    const chrome = {
      'background-image': `${bar_grad}, ${bg_grad}`,
      'background-size': `${bar_size}, ${bg_size}`,
      'background-position': `${bar_pos}, ${bg_pos}`,
      'background-repeat': 'no-repeat',
    };

    rules[`.plainmark-callout-header[data-callout-type="${type}"]`] = {
      color: title_color,
      ...chrome,
    };
    rules[`.plainmark-callout-body[data-callout-type="${type}"]`] = chrome;
    // A fenced-code body line: the per-type rule above outranks the code
    // block's own background-image, so restack bar over code shade over
    // callout tint rather than losing the code shading (CBLK-E-8).
    rules[`.plainmark-callout-body.plainmark-fenced-code[data-callout-type="${type}"]`] = {
      'background-image': `${bar_grad}, linear-gradient(${code_bg}, ${code_bg}), ${bg_grad}`,
      'background-size': `${bar_size}, ${bg_size}, ${bg_size}`,
      'background-position': `${bar_pos}, ${bg_pos}, ${bg_pos}`,
      'background-repeat': 'no-repeat',
    };
  }

  return rules;
}

export const callout_theme = EditorView.theme(build_callout_theme());
