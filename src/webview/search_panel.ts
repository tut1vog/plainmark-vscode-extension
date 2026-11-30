import { EditorSelection, type EditorState, type Extension, type Text } from '@codemirror/state';
import { EditorView, type Panel, type ViewUpdate, runScopeHandlers } from '@codemirror/view';
import {
  SearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  replaceAll,
  replaceNext,
  setSearchQuery,
} from '@codemirror/search';

interface SearchPanelOptions {
  // Quiet time after the last keystroke before the query applies, so a
  // half-typed word does not light up every letter in the document.
  debounce_ms: number;
}

type Attrs = Record<string, string | boolean | undefined>;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs,
  children: Array<Node | string> = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (key === 'checked' && node instanceof HTMLInputElement) node.checked = value === true;
    else if (key === 'value' && node instanceof HTMLInputElement) node.value = String(value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children) node.append(child);
  return node;
}

// Beyond this the count reads "1000+"; the full-document scan stays bounded.
const COUNT_CAP = 1000;

interface MatchScan {
  doc: Text;
  query: SearchQuery;
  from: number[];
  to: number[];
}

function same_search(a: SearchQuery, b: SearchQuery): boolean {
  return (
    a.search === b.search &&
    a.caseSensitive === b.caseSensitive &&
    a.regexp === b.regexp &&
    a.wholeWord === b.wholeWord
  );
}

function first_match_from(
  query: SearchQuery,
  state: EditorState,
  from: number,
): { from: number; to: number } | null {
  const step = query.getCursor(state, from).next();
  return step.done ? null : step.value;
}

// Document offset at the top of the on-screen area (not CM6's over-rendered viewport).
function visible_top(view: EditorView): number {
  const rect = view.scrollDOM.getBoundingClientRect();
  const height = Math.max(0, rect.top - view.documentTop);
  return view.lineBlockAtHeight(height).from;
}

function is_command_key(e: KeyboardEvent): boolean {
  return e.ctrlKey || e.metaKey || e.altKey || e.key === 'Escape' || /^F\d+$/.test(e.key);
}

class PlainmarkSearchPanel implements Panel {
  readonly dom: HTMLElement;
  readonly top = true;
  private query: SearchQuery;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private count_pending: ReturnType<typeof setTimeout> | null = null;
  private scan: MatchScan | null = null;
  private readonly search_field: HTMLInputElement;
  private readonly replace_field: HTMLInputElement;
  private readonly case_field: HTMLInputElement;
  private readonly re_field: HTMLInputElement;
  private readonly word_field: HTMLInputElement;
  private readonly count_el: HTMLElement;

  constructor(
    private readonly view: EditorView,
    private readonly debounce_ms: number,
  ) {
    const phrase = (text: string): string => view.state.phrase(text);
    this.query = getSearchQuery(view.state);
    const q = this.query;

    this.search_field = el('input', {
      class: 'cm-textfield',
      name: 'search',
      'main-field': 'true',
      form: '',
      placeholder: phrase('Find'),
      'aria-label': phrase('Find'),
      value: q.search,
    });
    this.search_field.addEventListener('input', () => this.schedule());

    this.replace_field = el('input', {
      class: 'cm-textfield',
      name: 'replace',
      form: '',
      placeholder: phrase('Replace'),
      'aria-label': phrase('Replace'),
      value: q.replace,
    });
    this.replace_field.addEventListener('input', () => this.commit());

    const checkbox = (name: string, checked: boolean): HTMLInputElement => {
      const box = el('input', { type: 'checkbox', name, form: '', checked });
      box.addEventListener('change', () => this.commit());
      return box;
    };
    this.case_field = checkbox('case', q.caseSensitive);
    this.re_field = checkbox('re', q.regexp);
    this.word_field = checkbox('word', q.wholeWord);

    const button = (
      name: string,
      label: string,
      title: string | null,
      onclick: () => void,
    ): HTMLButtonElement => {
      const b = el(
        'button',
        {
          class: 'cm-button',
          name,
          type: 'button',
          title: title ?? undefined,
          'aria-label': title ?? undefined,
        },
        [label],
      );
      b.addEventListener('click', onclick);
      return b;
    };
    const option = (box: HTMLInputElement, label: string): HTMLLabelElement =>
      el('label', { class: 'plainmark-search-option' }, [box, label]);

    this.count_el = el('span', { class: 'plainmark-search-count', 'aria-live': 'polite' });

    const rows: HTMLElement[] = [
      el('div', { class: 'plainmark-search-row' }, [
        this.search_field,
        this.count_el,
        button('prev', '↑', phrase('Previous match'), () => this.run(findPrevious, true)),
        button('next', '↓', phrase('Next match'), () => this.run(findNext, true)),
      ]),
    ];
    if (!view.state.readOnly) {
      rows.push(
        el('div', { class: 'plainmark-search-row' }, [
          this.replace_field,
          button('replace', phrase('Replace'), null, () => this.run(replaceNext)),
          button('replaceAll', phrase('Replace all'), null, () => this.run(replaceAll)),
        ]),
      );
    }
    rows.push(
      el('div', { class: 'plainmark-search-row plainmark-search-options' }, [
        option(this.case_field, phrase('Match case')),
        option(this.re_field, phrase('Regex')),
        option(this.word_field, phrase('Whole word')),
      ]),
    );

    const close = el(
      'button',
      { name: 'close', type: 'button', 'aria-label': phrase('close'), title: phrase('Close') },
      ['×'],
    );
    close.addEventListener('click', () => closeSearchPanel(view));

    this.dom = el('div', { class: 'cm-search' }, [...rows, close]);
    this.dom.addEventListener('keydown', (e) => this.keydown(e));
    this.refresh_count();
  }

  get pos(): number {
    return 80;
  }

  mount(): void {
    this.search_field.select();
  }

  update(update: ViewUpdate): void {
    let query_changed = false;
    for (const tr of update.transactions) {
      for (const effect of tr.effects) {
        if (!effect.is(setSearchQuery)) continue;
        query_changed = true;
        if (!effect.value.eq(this.query)) this.set_query(effect.value);
      }
    }
    if (query_changed) this.refresh_count();
    else if (update.docChanged) this.schedule_count();
    else if (update.selectionSet && this.count_pending === null) this.refresh_count();
  }

  destroy(): void {
    this.cancel();
    this.cancel_count();
  }

  private keydown(e: KeyboardEvent): void {
    if (e.key === 'Enter' && e.target === this.search_field) {
      e.preventDefault();
      this.run(e.shiftKey ? findPrevious : findNext, true);
      return;
    }
    if (e.key === 'Enter' && e.target === this.replace_field) {
      e.preventDefault();
      this.run(replaceNext);
      return;
    }
    // Scope handlers (F3 / Mod-g / Escape) read the committed query, so a
    // pending keystroke must land first.
    if (is_command_key(e)) this.flush();
    if (runScopeHandlers(this.view, e, 'search-panel')) e.preventDefault();
  }

  // `stay_on_initial`: a flush that just applied new text already selected its
  // initial match; stepping again would skip it.
  private run(command: (view: EditorView) => boolean, stay_on_initial = false): void {
    const selected = this.flush();
    if (selected && stay_on_initial) return;
    command(this.view);
  }

  private schedule(): void {
    this.cancel();
    this.pending = setTimeout(() => {
      this.pending = null;
      this.commit();
    }, this.debounce_ms);
  }

  private cancel(): void {
    if (this.pending === null) return;
    clearTimeout(this.pending);
    this.pending = null;
  }

  private flush(): boolean {
    if (this.pending === null) return false;
    this.cancel();
    return this.commit();
  }

  // Returns whether a new search selected its initial match.
  private commit(): boolean {
    const query = new SearchQuery({
      search: this.search_field.value,
      caseSensitive: this.case_field.checked,
      regexp: this.re_field.checked,
      wholeWord: this.word_field.checked,
      replace: this.replace_field.value,
    });
    if (query.eq(this.query)) return false;
    const search_changed = !same_search(query, this.query);
    this.query = query;
    this.view.dispatch({ effects: setSearchQuery.of(query) });
    return search_changed && query.valid && this.select_initial_match(query);
  }

  // First match on screen, else the first one below the screen, else the
  // first in the document.
  private select_initial_match(query: SearchQuery): boolean {
    const { state } = this.view;
    const match =
      first_match_from(query, state, visible_top(this.view)) ?? first_match_from(query, state, 0);
    if (!match) return false;
    const selection = EditorSelection.single(match.from, match.to);
    this.view.dispatch({
      selection,
      effects: EditorView.scrollIntoView(selection.main, { y: 'nearest' }),
      userEvent: 'select.search',
    });
    return true;
  }

  private schedule_count(): void {
    this.cancel_count();
    this.count_pending = setTimeout(() => {
      this.count_pending = null;
      this.refresh_count();
    }, this.debounce_ms);
  }

  private cancel_count(): void {
    if (this.count_pending === null) return;
    clearTimeout(this.count_pending);
    this.count_pending = null;
  }

  private scan_matches(state: EditorState, query: SearchQuery): MatchScan {
    const scan = this.scan;
    if (scan && scan.doc === state.doc && same_search(scan.query, query)) return scan;
    const from: number[] = [];
    const to: number[] = [];
    const cursor = query.getCursor(state);
    for (let step = cursor.next(); !step.done && from.length < COUNT_CAP; step = cursor.next()) {
      from.push(step.value.from);
      to.push(step.value.to);
    }
    this.scan = { doc: state.doc, query, from, to };
    return this.scan;
  }

  private refresh_count(): void {
    this.cancel_count();
    const { state } = this.view;
    const query = getSearchQuery(state);
    if (!query.valid) {
      this.scan = null;
      this.count_el.textContent = '';
      this.count_el.classList.remove('plainmark-search-count-none');
      return;
    }
    const { from, to } = state.selection.main;
    const scan = this.scan_matches(state, query);
    const total = scan.from.length;
    let lo = 0;
    let hi = total;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (scan.from[mid] < from) lo = mid + 1;
      else hi = mid;
    }
    let current = 0;
    for (let i = lo; i < total && scan.from[i] === from; i++) {
      if (scan.to[i] === to) current = i + 1;
    }
    const total_text = total >= COUNT_CAP ? `${COUNT_CAP}+` : String(total);
    this.count_el.textContent =
      total === 0
        ? this.view.state.phrase('No results')
        : current > 0
          ? `${current} of ${total_text}`
          : `${total_text} ${total === 1 ? 'match' : 'matches'}`;
    this.count_el.classList.toggle('plainmark-search-count-none', total === 0);
  }

  private set_query(query: SearchQuery): void {
    this.cancel();
    this.query = query;
    this.search_field.value = query.search;
    this.replace_field.value = query.replace;
    this.case_field.checked = query.caseSensitive;
    this.re_field.checked = query.regexp;
    this.word_field.checked = query.wholeWord;
  }
}

export function plainmark_search_panel(options: SearchPanelOptions): (view: EditorView) => Panel {
  return (view) => new PlainmarkSearchPanel(view, options.debounce_ms);
}

// CM6's panel + search-match colors come from its light baseTheme (the
// darkTheme facet is unset) and its controls sit at 70% of the body font —
// route everything through --vscode-* vars, mirroring autocomplete_theme.
export const search_panel_theme: Extension = EditorView.theme({
  // Float over the scroller like VS Code's find widget instead of taking a
  // full-width flex row that pushes the document down.
  '.cm-panels.cm-panels-top': {
    position: 'absolute',
    top: '0',
    right: '28px',
    left: 'auto',
    width: 'max-content',
    maxWidth: 'calc(100% - 56px)',
    zIndex: '300',
    backgroundColor:
      'var(--vscode-editorWidget-background, var(--vscode-editor-background, #ffffff))',
    color: 'var(--vscode-editorWidget-foreground, var(--vscode-foreground, inherit))',
    border: '1px solid var(--vscode-widget-border, var(--vscode-editorWidget-border, transparent))',
    borderTop: 'none',
    borderRadius: '0 0 4px 4px',
    boxShadow: '0 0 8px 2px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.16))',
  },
  '.cm-panel.cm-search': {
    fontFamily: 'var(--vscode-font-family, system-ui, sans-serif)',
    fontSize: 'var(--vscode-font-size, 13px)',
    padding: '6px 28px 6px 8px',
    position: 'relative',
  },
  '.cm-panel.cm-search .plainmark-search-row': {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    marginBottom: '4px',
  },
  '.cm-panel.cm-search .plainmark-search-options': {
    gap: '10px',
    marginBottom: '0',
  },
  '.cm-panel.cm-search .plainmark-search-option': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    whiteSpace: 'nowrap',
  },
  '.cm-panel.cm-search .cm-textfield, .cm-panel.cm-search .cm-button, .cm-panel.cm-search label': {
    font: 'inherit',
    margin: '0',
  },
  '.cm-panel.cm-search .plainmark-search-count': {
    minWidth: '5.5em',
    whiteSpace: 'nowrap',
    textAlign: 'center',
    color: 'var(--vscode-descriptionForeground, inherit)',
  },
  '.cm-panel.cm-search .plainmark-search-count-none': {
    color: 'var(--vscode-errorForeground, #f14c4c)',
  },
  '.cm-panel.cm-search input[type="checkbox"]': {
    margin: '0',
    accentColor: 'var(--vscode-focusBorder, #0078d4)',
  },
  '.cm-panel.cm-search .cm-textfield': {
    flex: '1 1 200px',
    minWidth: '200px',
    padding: '3px 6px',
    backgroundColor: 'var(--vscode-input-background, #ffffff)',
    color: 'var(--vscode-input-foreground, inherit)',
    border: '1px solid var(--vscode-input-border, var(--vscode-editorWidget-border, transparent))',
    borderRadius: '2px',
  },
  '.cm-panel.cm-search .cm-textfield::placeholder': {
    color: 'var(--vscode-input-placeholderForeground, inherit)',
    opacity: '0.7',
  },
  '.cm-panel.cm-search .cm-textfield:focus': {
    outline: '1px solid var(--vscode-focusBorder, #0090f1)',
    outlineOffset: '-1px',
  },
  '.cm-panel.cm-search .cm-button': {
    minHeight: '24px',
    padding: '2px 8px',
    backgroundImage: 'none',
    backgroundColor:
      'var(--vscode-button-secondaryBackground, var(--vscode-button-background, #5f6a79))',
    color: 'var(--vscode-button-secondaryForeground, var(--vscode-button-foreground, #ffffff))',
    border: '1px solid var(--vscode-button-border, transparent)',
    borderRadius: '2px',
    cursor: 'pointer',
  },
  '.cm-panel.cm-search .cm-button:hover': {
    backgroundColor:
      'var(--vscode-button-secondaryHoverBackground, var(--vscode-button-hoverBackground, #4c5561))',
  },
  '.cm-panel.cm-search [name="close"]': {
    position: 'absolute',
    top: '4px',
    right: '6px',
    width: '20px',
    height: '20px',
    padding: '0',
    margin: '0',
    border: 'none',
    borderRadius: '3px',
    background: 'transparent',
    font: 'inherit',
    fontSize: '16px',
    lineHeight: '1',
    cursor: 'pointer',
    color: 'var(--vscode-icon-foreground, var(--vscode-editorWidget-foreground, inherit))',
  },
  '.cm-panel.cm-search [name="close"]:hover': {
    backgroundColor: 'var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.2))',
  },
  '.cm-searchMatch': {
    backgroundColor: 'var(--vscode-editor-findMatchHighlightBackground, rgba(234, 92, 0, 0.33))',
    outline: '1px solid var(--vscode-editor-findMatchHighlightBorder, rgba(234, 92, 0, 0.6))',
    borderRadius: '2px',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'var(--vscode-editor-findMatchBackground, rgba(234, 92, 0, 0.6))',
    outline: '1px solid var(--vscode-editor-findMatchBorder, var(--vscode-focusBorder, #0078d4))',
  },
  // The inline-code mark nests inside the (lowest-precedence, outermost)
  // search span and would paint its opaque background over the match.
  '.cm-searchMatch .plainmark-inline-code': {
    backgroundColor: 'transparent',
  },
});
