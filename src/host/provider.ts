import * as vscode from 'vscode';
import { create_sync_loop, type CursorPosition, type SyncEditApplier } from '../sync/loop.js';
import type {
  HostToWebviewMessage,
  HostPasteImageReplyMessage,
  WebviewPasteImageMessage,
  WebviewToHostMessage,
} from '../sync/protocol.js';
import { native_to_lf } from '../sync/translate.js';
import { plan_full_replace } from './full_replace.js';
import { build_webview_html, getNonce } from './webview_html.js';
import { classify_link_click } from './link_click.js';
import { normalize_theme_id, theme_css_for } from '../theme/themes.js';
import {
  resolve_plainmark_styles,
  watch_styles,
  type ResolvedStyle,
  type StyleWatchHandle,
} from './styles.js';
import { read_prettify_seams } from './prettify_seams.js';
import { read_table_keybindings } from './table_keybindings.js';
import type { ResolvedTableKeybindings } from '../common/table_keybindings.js';
import { register_outline } from './outline.js';
import { count_words, word_count_label } from './word_count.js';
import { large_file_warning_message, should_warn_large_file } from './large_file.js';
import {
  dedupe_file_name,
  document_base_name,
  image_file_name,
  plan_save_dir,
  relative_path,
} from './image_paste.js';
import { create_logger } from '../log.js';

const sync_log = create_logger('sync');
const init_log = create_logger('init');
const widget_log = create_logger('widget');

const STATUS_BAR_DEBOUNCE_MS = 200;

// esbuild define: `false` in `pnpm run build` / `build:dev`, so every test-seam branch below is dead code (the minified release bundles drop it entirely); `true` only in the desktop integration build.
declare const PLAINMARK_TEST_HOOK: boolean;

export class PlainmarkEditorProvider implements vscode.CustomTextEditorProvider {
  static readonly viewType = 'tutivog.plainmark';

  private static active_panels = new Set<vscode.WebviewPanel>();
  private static last_active_panel: vscode.WebviewPanel | null = null;
  private static large_file_warned = false;
  // Per-panel document map — `openInTextEditor` needs the document URI for the
  // panel that fired the title-bar button (no document arg from the button).
  private static panel_documents = new WeakMap<vscode.WebviewPanel, vscode.TextDocument>();
  // Most-recent cursor reported by each Plainmark webview, fed by the
  // sync loop's on_cursor_changed hook. Read by `openInTextEditor` to seed the
  // text editor's selection. Map (strong refs) because we look up by panel
  // identity from the active-panel resolver, not the panel object's lifetime.
  private static panel_cursors = new Map<vscode.WebviewPanel, CursorPosition>();
  // Pending caret to seed a Plainmark webview on its first sync after
  // a text-editor → Plainmark toggle. Keyed by `uri.toString()` so the cursor
  // survives the brief window between `openWith` and the new webview's `ready`.
  private static pending_initial_cursor = new Map<string, CursorPosition>();
  // Fan-out of webview caret reports so the outline view can follow the caret
  // without coupling to the sync loop. Carries the document URI + caret line.
  private static readonly _on_did_change_cursor = new vscode.EventEmitter<{
    uri: string;
    line: number;
  }>();
  static readonly on_did_change_cursor = PlainmarkEditorProvider._on_did_change_cursor.event;
  // Test seam (see resolveCustomTextEditor): maps a bound document's URI string
  // to its live webview-message dispatch. Written only in the desktop
  // integration build (PLAINMARK_TEST_HOOK); a shipped bundle never populates it.
  private static readonly test_message_injectors = new Map<
    string,
    (raw: unknown) => Promise<void>
  >();

  static get_active_panel(): vscode.WebviewPanel | null {
    if (
      PlainmarkEditorProvider.last_active_panel &&
      PlainmarkEditorProvider.last_active_panel.active &&
      PlainmarkEditorProvider.last_active_panel.visible
    ) {
      return PlainmarkEditorProvider.last_active_panel;
    }
    for (const panel of PlainmarkEditorProvider.active_panels) {
      if (panel.active && panel.visible) return panel;
    }
    return null;
  }

  static get_panel_for_uri(uri: vscode.Uri): vscode.WebviewPanel | null {
    const uri_string = uri.toString();
    // One document split into two Plainmark editors has two panels; target the one the user last focused.
    const last = PlainmarkEditorProvider.last_active_panel;
    if (last && PlainmarkEditorProvider.panel_documents.get(last)?.uri.toString() === uri_string) {
      return last;
    }
    for (const panel of PlainmarkEditorProvider.active_panels) {
      if (PlainmarkEditorProvider.panel_documents.get(panel)?.uri.toString() === uri_string) {
        return panel;
      }
    }
    return null;
  }

  private static status_bar_item: vscode.StatusBarItem | null = null;
  // The last counted document version — a view-state change or an echo fire
  // that carries no new version reuses the label instead of rescanning.
  private static status_bar_cache: { uri: string; version: number; text: string } | null = null;
  private static status_bar_timer: ReturnType<typeof setTimeout> | undefined;

  // Custom editors get no built-in Ln/Col/selection status entry, so this item
  // is the only document indicator a Plainmark tab shows.
  private static refresh_status_bar(): void {
    const item = PlainmarkEditorProvider.status_bar_item;
    if (!item) return;
    const panel = PlainmarkEditorProvider.get_active_panel();
    const document = panel ? PlainmarkEditorProvider.panel_documents.get(panel) : undefined;
    if (!document) {
      item.hide();
      return;
    }
    const uri = document.uri.toString();
    let cache = PlainmarkEditorProvider.status_bar_cache;
    if (!cache || cache.uri !== uri || cache.version !== document.version) {
      cache = {
        uri,
        version: document.version,
        text: word_count_label(count_words(document.getText())),
      };
      PlainmarkEditorProvider.status_bar_cache = cache;
    }
    item.text = cache.text;
    item.show();
  }

  // Document changes arrive in bursts (each keystroke fires two or more change
  // events, once per bound panel), so the whole-document rescan is debounced.
  private static schedule_status_bar_refresh(): void {
    clearTimeout(PlainmarkEditorProvider.status_bar_timer);
    PlainmarkEditorProvider.status_bar_timer = setTimeout(
      () => PlainmarkEditorProvider.refresh_status_bar(),
      STATUS_BAR_DEBOUNCE_MS,
    );
  }

  private static set_editor_active_context(active: boolean): void {
    void vscode.commands.executeCommand('setContext', 'tutivog.plainmark.editorIsActive', active);
  }

  private static refresh_editor_active_context(): void {
    let any_active = false;
    for (const panel of PlainmarkEditorProvider.active_panels) {
      if (panel.active) {
        any_active = true;
        break;
      }
    }
    PlainmarkEditorProvider.set_editor_active_context(any_active);
  }

  static register(context: vscode.ExtensionContext): vscode.Disposable {
    const editor = vscode.window.registerCustomEditorProvider(
      PlainmarkEditorProvider.viewType,
      new PlainmarkEditorProvider(context),
      { webviewOptions: { retainContextWhenHidden: true } },
    );
    // Muzzle workbench Undo/Redo while our editor is active; without this both
    // CM6 (in the webview) and the workbench undo handler fire on the same
    // Ctrl+Z and race our applyEdit. Log markers:
    // if a user reports undo corruption, these logs prove whether the muzzle
    // intercepted the workbench path or it slipped through (e.g. the macOS
    // double-dispatch in vscode#241801).
    const noop_undo = vscode.commands.registerCommand('tutivog.plainmark.noop_undo', () => {
      sync_log.debug('noop_undo fired');
    });
    const noop_redo = vscode.commands.registerCommand('tutivog.plainmark.noop_redo', () => {
      sync_log.debug('noop_redo fired');
    });
    // Muzzle Ctrl/Cmd+F so the workbench doesn't act on it while CM6's in-webview
    // search owns find; same pattern as the Undo/Redo muzzle above.
    const noop_find = vscode.commands.registerCommand('tutivog.plainmark.noop_find', () => {
      sync_log.debug('noop_find fired');
    });
    const insert_table = vscode.commands.registerCommand('tutivog.plainmark.insertTable', () => {
      const panel = PlainmarkEditorProvider.get_active_panel();
      void panel?.webview.postMessage({ type: 'insert_table' } satisfies HostToWebviewMessage);
    });
    const insert_footnote = vscode.commands.registerCommand(
      'tutivog.plainmark.insertFootnote',
      () => {
        const panel = PlainmarkEditorProvider.get_active_panel();
        void panel?.webview.postMessage({ type: 'insert_footnote' } satisfies HostToWebviewMessage);
      },
    );
    const normalize_list_indent = vscode.commands.registerCommand(
      'tutivog.plainmark.normalizeListIndentation',
      () => {
        const panel = PlainmarkEditorProvider.get_active_panel();
        void panel?.webview.postMessage({
          type: 'normalize_list_indent',
        } satisfies HostToWebviewMessage);
      },
    );
    const expand_paragraph_seams = vscode.commands.registerCommand(
      'tutivog.plainmark.addBlankLinesBetweenParagraphs',
      () => {
        const panel = PlainmarkEditorProvider.get_active_panel();
        void panel?.webview.postMessage({
          type: 'expand_paragraph_seams',
        } satisfies HostToWebviewMessage);
      },
    );
    const compact_paragraph_seams = vscode.commands.registerCommand(
      'tutivog.plainmark.compactParagraphs',
      () => {
        const panel = PlainmarkEditorProvider.get_active_panel();
        void panel?.webview.postMessage({
          type: 'compact_paragraph_seams',
        } satisfies HostToWebviewMessage);
      },
    );
    const prettify_seams = vscode.commands.registerCommand(
      'tutivog.plainmark.prettifyDocument',
      () => {
        const panel = PlainmarkEditorProvider.get_active_panel();
        if (!panel) return;
        // Every tracked panel is registered in panel_documents on resolve.
        const uri = PlainmarkEditorProvider.panel_documents.get(panel)!.uri;
        const { resolved, warnings } = read_prettify_seams(uri);
        for (const warning of warnings) {
          init_log.warn(warning);
          void vscode.window.showWarningMessage(warning);
        }
        void panel.webview.postMessage({
          type: 'prettify_seams',
          seams: resolved,
        } satisfies HostToWebviewMessage);
      },
    );
    // `vscode.openWith` with viewId `'default'` is the
    // documented way to switch a custom-editor tab back to VS Code's built-in
    // text editor. Plain
    // openWith does NOT close the source tab when both editors can hold the
    // same TextDocument — both tabs persist in the column. We open the
    // destination first (so the document keeps a live view, no dirty-state
    // save prompt) then close the source tab via the Tab API.
    const open_in_text_editor = vscode.commands.registerCommand(
      'tutivog.plainmark.openInTextEditor',
      async (uri?: vscode.Uri) => {
        const panel = PlainmarkEditorProvider.get_active_panel();
        const target_uri =
          uri ?? (panel ? PlainmarkEditorProvider.panel_documents.get(panel)?.uri : undefined);
        if (!target_uri) {
          init_log.warn('openInTextEditor: no target uri');
          return;
        }
        const source_tab = find_tab_for(target_uri, PlainmarkEditorProvider.viewType);
        // Replay the webview's last reported caret on the text editor.
        const cached_cursor = panel ? PlainmarkEditorProvider.panel_cursors.get(panel) : undefined;
        const show_options: vscode.TextDocumentShowOptions = {
          viewColumn: source_tab?.group.viewColumn ?? panel?.viewColumn,
        };
        if (cached_cursor) {
          const pos = new vscode.Position(cached_cursor.line, cached_cursor.character);
          show_options.selection = new vscode.Range(pos, pos);
        }
        await vscode.commands.executeCommand(
          'vscode.openWith',
          target_uri,
          'default',
          show_options,
        );
        if (source_tab) {
          await vscode.window.tabGroups.close(source_tab);
        }
      },
    );
    const open_in_plainmark = vscode.commands.registerCommand(
      'tutivog.plainmark.openInPlainmark',
      async (uri?: vscode.Uri) => {
        const text_editor = vscode.window.activeTextEditor;
        const editor_target = uri ?? text_editor?.document.uri;
        if (!editor_target) {
          init_log.warn('openInPlainmark: no target uri');
          return;
        }
        // Stash the text editor's caret; the next sync the new
        // Plainmark webview receives will fold it into `initial_cursor` via
        // the loop's consume_initial_cursor hook.
        const editor_for_target =
          text_editor && text_editor.document.uri.toString() === editor_target.toString()
            ? text_editor
            : vscode.window.visibleTextEditors.find(
                (e) => e.document.uri.toString() === editor_target.toString(),
              );
        // openWith on a uri with a live Plainmark panel only REVEALS it — no
        // resolve, no ready handshake, so nothing would consume the stash and
        // an arbitrary later sync would replay it as a caret jump + focus steal.
        const will_resolve_new_panel =
          PlainmarkEditorProvider.get_panel_for_uri(editor_target) === null;
        if (editor_for_target && will_resolve_new_panel) {
          const active = editor_for_target.selection.active;
          PlainmarkEditorProvider.pending_initial_cursor.set(editor_target.toString(), {
            line: active.line,
            character: active.character,
          });
        }
        const source_tab = find_tab_for(editor_target, 'default');
        try {
          await vscode.commands.executeCommand(
            'vscode.openWith',
            editor_target,
            PlainmarkEditorProvider.viewType,
            source_tab?.group.viewColumn ?? text_editor?.viewColumn,
          );
        } catch (err) {
          // A failed reopen resolves no panel, so nothing would consume the stash — the next open would replay it.
          PlainmarkEditorProvider.pending_initial_cursor.delete(editor_target.toString());
          throw err;
        }
        if (source_tab) {
          await vscode.window.tabGroups.close(source_tab);
        }
      },
    );
    const select_theme = vscode.commands.registerCommand(
      'tutivog.plainmark.selectTheme',
      async () => {
        const config = vscode.workspace.getConfiguration('plainmark');
        const current = config.get<string>('theme', 'default');
        const items: (vscode.QuickPickItem & { value: string })[] = [
          { label: 'Default', detail: 'Adapts to the VS Code color theme', value: 'default' },
          { label: 'GitHub Light', value: 'github-light' },
          { label: 'GitHub Dark', value: 'github-dark' },
          {
            label: 'Claudify',
            detail: 'Anthropic-inspired warm cream and terracotta palette',
            value: 'claudify',
          },
        ];
        for (const item of items) {
          if (item.value === current) item.description = 'current';
        }
        const picked = await vscode.window.showQuickPick(items, {
          placeHolder: 'Select Plainmark theme',
        });
        if (!picked) return;
        await config.update('theme', picked.value, vscode.ConfigurationTarget.Global);
      },
    );
    const status_bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    PlainmarkEditorProvider.status_bar_item = status_bar;
    const outline = register_outline({
      view_type: PlainmarkEditorProvider.viewType,
      get_panel_for_uri: (uri) => PlainmarkEditorProvider.get_panel_for_uri(uri),
      on_did_change_cursor: PlainmarkEditorProvider.on_did_change_cursor,
    });
    const disposables: vscode.Disposable[] = [
      editor,
      noop_undo,
      noop_redo,
      noop_find,
      insert_table,
      insert_footnote,
      normalize_list_indent,
      expand_paragraph_seams,
      compact_paragraph_seams,
      prettify_seams,
      open_in_text_editor,
      open_in_plainmark,
      select_theme,
      outline,
      status_bar,
      new vscode.Disposable(() => clearTimeout(PlainmarkEditorProvider.status_bar_timer)),
    ];
    // Test command: pushes a synthetic webview message into a panel's real
    // dispatch, keyed by document URI. Not declared in package.json
    // `contributes.commands`, and compiled out of shipped bundles (PLAINMARK_TEST_HOOK).
    if (PLAINMARK_TEST_HOOK) {
      disposables.push(
        vscode.commands.registerCommand(
          'tutivog.plainmark.__test__inject_message',
          async (uri_string: string, raw: unknown): Promise<void> => {
            await PlainmarkEditorProvider.test_message_injectors.get(uri_string)?.(raw);
          },
        ),
      );
    }
    return vscode.Disposable.from(...disposables);
  }

  constructor(private readonly context: vscode.ExtensionContext) {}

  resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken,
  ): void {
    // SHELL-C-16: advisory only — the document still opens fully rendered.
    const doc_length = document.getText().length;
    if (should_warn_large_file(doc_length, PlainmarkEditorProvider.large_file_warned)) {
      PlainmarkEditorProvider.large_file_warned = true;
      void vscode.window.showInformationMessage(large_file_warning_message(doc_length));
    }
    const document_dir_uri = compute_document_dir_uri(document.uri);
    // Whitelist the document's workspace folder too, so images saved outside the document dir (e.g. via plainmark.imagePasteLocation) still load in the webview (IMG-I-3).
    const workspace_folder_uri = vscode.workspace.getWorkspaceFolder(document.uri)?.uri ?? null;
    // Default `localResourceRoots` is `[extensionUri]`. Overriding it without
    // including the extension dir would 401-block `dist/webview.js` itself.
    const dist_uri = vscode.Uri.joinPath(this.context.extensionUri, 'dist');

    // Style watch handle is recreated on `plainmark.styles` config change
    // (full webview reload — THEME-R-8). Stored in a closure
    // so the disposer can release the prior set before installing a new one.
    let style_watch: StyleWatchHandle | null = null;
    const install_styles = (change?: vscode.ConfigurationChangeEvent): ResolvedStyle[] => {
      style_watch?.dispose();
      const { resolved, resource_roots, warnings } = resolve_plainmark_styles(
        document.uri,
        webviewPanel.webview,
      );
      webviewPanel.webview.options = {
        enableScripts: true,
        enableForms: false,
        localResourceRoots: [
          dist_uri,
          ...(document_dir_uri ? [document_dir_uri] : []),
          ...(workspace_folder_uri ? [workspace_folder_uri] : []),
          ...resource_roots,
        ],
      };
      for (const warning of warnings) {
        if (change && !first_warning_for(change, warning)) continue;
        void vscode.window.showWarningMessage(warning);
      }
      style_watch = watch_styles(resolved, webviewPanel.webview);
      return resolved;
    };

    const compute_keybindings = (
      change?: vscode.ConfigurationChangeEvent,
    ): ResolvedTableKeybindings => {
      const { resolved, warnings } = read_table_keybindings(document.uri);
      for (const warning of warnings) {
        init_log.warn(warning);
        if (change && !first_warning_for(change, warning)) continue;
        void vscode.window.showWarningMessage(warning);
      }
      return resolved;
    };

    const compute_paste_table_conversion = (): boolean =>
      vscode.workspace
        .getConfiguration('plainmark', document.uri)
        .get<boolean>('paste.convertTables', true);

    const compute_paste_rich_text = (): boolean =>
      vscode.workspace
        .getConfiguration('plainmark', document.uri)
        .get<boolean>('paste.convertRichText', true);

    let current_styles = install_styles();
    let current_keybindings = compute_keybindings();
    webviewPanel.webview.html = this.getHtml(
      webviewPanel.webview,
      current_styles,
      current_keybindings,
      compute_paste_table_conversion(),
      compute_paste_rich_text(),
    );

    const document_dir_webview_uri = document_dir_uri
      ? webviewPanel.webview.asWebviewUri(document_dir_uri).toString()
      : null;
    const document_dir_webview_uri_base = document_dir_webview_uri
      ? document_dir_webview_uri.endsWith('/')
        ? document_dir_webview_uri
        : `${document_dir_webview_uri}/`
      : null;

    const get_eol = (): '\r\n' | '\n' => (document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n');

    const applier: SyncEditApplier = {
      async apply_full_replace(uri_string: string, lf_text: string): Promise<boolean> {
        // Pure decision (URI guard + EOL translation + whole-doc range) lives in
        // full_replace.ts; only the vscode WorkspaceEdit/applyEdit wiring stays
        // here. The plan's range reproduces
        // [positionAt(0), positionAt(getText().length)] via line_count +
        // last_line_length, so the applied edit is byte-identical.
        const last_line = document.lineCount - 1;
        const plan = plan_full_replace(
          {
            uri: document.uri.toString(),
            eol: get_eol(),
            line_count: document.lineCount,
            last_line_length: document.lineAt(last_line).text.length,
          },
          uri_string,
          lf_text,
        );
        if (plan.kind === 'skip') return false;
        const we = new vscode.WorkspaceEdit();
        we.replace(
          document.uri,
          new vscode.Range(
            new vscode.Position(plan.start.line, plan.start.character),
            new vscode.Position(plan.end.line, plan.end.character),
          ),
          plan.text,
        );
        return await vscode.workspace.applyEdit(we);
      },
    };

    // whole-doc sync reads the text several times per keystroke — cache the LF copy per document version
    let lf_text_cache: { version: number; text: string } | null = null;
    const get_lf_text = (): string => {
      if (lf_text_cache?.version !== document.version) {
        lf_text_cache = { version: document.version, text: native_to_lf(document.getText()) };
      }
      return lf_text_cache.text;
    };

    const loop = create_sync_loop(
      {
        uri_string: document.uri.toString(),
        get_text: get_lf_text,
        get_version: () => document.version,
        get_document_dir_webview_uri: () => document_dir_webview_uri_base,
      },
      { post_message: (m) => void webviewPanel.webview.postMessage(m) },
      applier,
      {
        on_cursor_changed: (pos) => {
          PlainmarkEditorProvider.panel_cursors.set(webviewPanel, pos);
          PlainmarkEditorProvider._on_did_change_cursor.fire({
            uri: document.uri.toString(),
            line: pos.line,
          });
        },
        consume_initial_cursor: () => {
          const key = document.uri.toString();
          const pos = PlainmarkEditorProvider.pending_initial_cursor.get(key) ?? null;
          if (pos) PlainmarkEditorProvider.pending_initial_cursor.delete(key);
          return pos;
        },
      },
    );

    // Extracted so the desktop integration harness can drive this exact dispatch
    // with a synthetic `update` (see the test seam below). Returns the loop's
    // promise so a test can await the resulting apply; production discards it
    // (`void`), keeping the fire-and-forget behavior byte-identical.
    const dispatch_webview_message = (raw: unknown): Promise<void> => {
      const message = parse_webview_message(raw);
      // IPC-boundary trace gated to non-`update` messages — `update` already
      // logs per-message inside loop.ts and fires on every keystroke. This
      // line catches `ready`, `link_click`, and any future sideband types so
      // future "host silent" triage distinguishes IPC drop from internal
      // short-circuit without code edits.
      if (message?.type !== 'update') {
        sync_log.debug('onDidReceiveMessage', { type: message?.type ?? '<non-string>' });
      }
      if (!message) return Promise.resolve();
      switch (message.type) {
        case 'link_click':
          try_handle_link_click(message, document.uri);
          return Promise.resolve();
        case 'style_load_error':
          try_handle_style_load_error(message);
          return Promise.resolve();
        case 'table_edit_error':
          try_handle_table_edit_error(message);
          return Promise.resolve();
        case 'sync_apply_error':
          try_handle_sync_apply_error(message);
          return Promise.resolve();
        case 'paste_image':
          void handle_paste_image(message, document, webviewPanel.webview);
          return Promise.resolve();
        case 'read_clipboard': {
          const deliver = (text: string): void =>
            void webviewPanel.webview.postMessage({
              type: 'clipboard_text',
              text,
            } satisfies HostToWebviewMessage);
          // A denied read (vscode.dev without clipboard permission) must still
          // reply, or the webview's pending paste never clears.
          void vscode.env.clipboard.readText().then(deliver, (err: unknown) => {
            widget_log.warn('clipboard read failed', { detail: String(err) });
            deliver('');
          });
          return Promise.resolve();
        }
        case 'ready':
        case 'update':
        case 'cursor_changed':
          return loop.handle_webview_message(raw);
        default: {
          // A new protocol variant without a case here fails to compile.
          const unhandled: never = message;
          sync_log.debug('unknown webview message dropped', {
            type: (unhandled as { type: string }).type,
          });
          return Promise.resolve();
        }
      }
    };
    const sub_msg = webviewPanel.webview.onDidReceiveMessage(
      (raw) => void dispatch_webview_message(raw),
    );

    // Test seam, compiled out of shipped bundles (PLAINMARK_TEST_HOOK): the
    // desktop integration build registers this panel's real dispatch so
    // `tutivog.plainmark.__test__inject_message` can push a synthetic webview
    // `update` into it. The Mocha suite runs in the extension host and cannot
    // type into the webview iframe, so this is the smallest seam that exercises
    // onDidReceiveMessage → sync loop → apply_full_replace end to end.
    if (PLAINMARK_TEST_HOOK) {
      PlainmarkEditorProvider.test_message_injectors.set(
        document.uri.toString(),
        dispatch_webview_message,
      );
    }

    const sub_config = vscode.workspace.onDidChangeConfiguration((e) => {
      const styles_changed = e.affectsConfiguration('plainmark.styles', document.uri);
      const keys_changed = e.affectsConfiguration('plainmark.tableKeybindings', document.uri);
      const theme_changed = e.affectsConfiguration('plainmark.theme');
      const paste_changed =
        e.affectsConfiguration('plainmark.paste.convertTables', document.uri) ||
        e.affectsConfiguration('plainmark.paste.convertRichText', document.uri);
      if (!styles_changed && !keys_changed && !theme_changed && !paste_changed) return;
      init_log.debug('plainmark configuration changed — reloading webview', {
        styles_changed,
        keys_changed,
        theme_changed,
        paste_changed,
      });
      if (styles_changed) current_styles = install_styles(e);
      if (keys_changed) current_keybindings = compute_keybindings(e);
      // Full webview-html reload per THEME-R-8: re-setting `webview.html` reboots
      // the webview process; CM6 state is rebuilt via the `ready` handshake.
      webviewPanel.webview.html = this.getHtml(
        webviewPanel.webview,
        current_styles,
        current_keybindings,
        compute_paste_table_conversion(),
        compute_paste_rich_text(),
      );
    });

    const sub_change = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.toString() !== document.uri.toString()) return;
      loop.handle_text_document_change(document.uri.toString());
      PlainmarkEditorProvider.schedule_status_bar_refresh();
    });

    PlainmarkEditorProvider.active_panels.add(webviewPanel);
    PlainmarkEditorProvider.panel_documents.set(webviewPanel, document);
    if (webviewPanel.active) PlainmarkEditorProvider.last_active_panel = webviewPanel;
    PlainmarkEditorProvider.refresh_editor_active_context();
    PlainmarkEditorProvider.refresh_status_bar();
    let was_active = webviewPanel.active;
    const sub_view_state = webviewPanel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active) {
        PlainmarkEditorProvider.last_active_panel = e.webviewPanel;
      }
      PlainmarkEditorProvider.refresh_editor_active_context();
      PlainmarkEditorProvider.refresh_status_bar();
      // Refocus CM6 only on the inactive→active edge (avoid focus-steal): VS Code focuses the iframe, not the inner contenteditable, so the retained caret won't render.
      if (e.webviewPanel.active && !was_active) {
        void webviewPanel.webview.postMessage({
          type: 'focus_editor',
        } satisfies HostToWebviewMessage);
      }
      was_active = e.webviewPanel.active;
    });

    webviewPanel.onDidDispose(() => {
      sub_msg.dispose();
      sub_change.dispose();
      sub_view_state.dispose();
      sub_config.dispose();
      style_watch?.dispose();
      PlainmarkEditorProvider.active_panels.delete(webviewPanel);
      PlainmarkEditorProvider.panel_documents.delete(webviewPanel);
      PlainmarkEditorProvider.panel_cursors.delete(webviewPanel);
      // No-op unless the test seam populated it (see resolveCustomTextEditor).
      PlainmarkEditorProvider.test_message_injectors.delete(document.uri.toString());
      if (PlainmarkEditorProvider.last_active_panel === webviewPanel) {
        PlainmarkEditorProvider.last_active_panel = null;
      }
      PlainmarkEditorProvider.refresh_editor_active_context();
      PlainmarkEditorProvider.refresh_status_bar();
    });
  }

  private getHtml(
    webview: vscode.Webview,
    styles: readonly ResolvedStyle[],
    keybindings: ResolvedTableKeybindings,
    pasteTableConversion: boolean,
    pasteRichText: boolean,
  ): string {
    // Gather the vscode-dependent values (asWebviewUri, cspSource, theme config)
    // here; the pure string construction (CSP, nonce placement, escaping,
    // `</script>` neutralization) lives in webview_html.ts so vitest can test it.
    const asWebviewUri = (...segments: string[]): string =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, ...segments)).toString();
    const theme_id = normalize_theme_id(
      vscode.workspace.getConfiguration('plainmark').get('theme'),
    );
    return build_webview_html({
      nonce: getNonce(),
      cspSource: webview.cspSource,
      scriptUri: asWebviewUri('dist', 'webview.js'),
      mathjaxUri: asWebviewUri('dist', 'mathjax.js'),
      mermaidUri: asWebviewUri('dist', 'mermaid.js'),
      grammarsUri: asWebviewUri('dist', 'grammars.js'),
      fontsBase: `${asWebviewUri('dist', 'fonts')}/`,
      themeId: theme_id,
      themeCss: theme_css_for(theme_id),
      styleHrefs: styles.map(({ href }) => href),
      keybindings,
      pasteTableConversion,
      pasteRichText,
    });
  }
}

// Every open panel re-resolves its settings on the same change event, so an identical warning is shown once per event, not once per panel.
const warned_per_change = new WeakMap<vscode.ConfigurationChangeEvent, Set<string>>();

function first_warning_for(change: vscode.ConfigurationChangeEvent, warning: string): boolean {
  let seen = warned_per_change.get(change);
  if (!seen) {
    seen = new Set();
    warned_per_change.set(change, seen);
  }
  if (seen.has(warning)) return false;
  seen.add(warning);
  return true;
}

// Narrow an untrusted IPC payload to the shared wire union at the host boundary;
// a string `type` discriminant is the only structural guarantee we assert here.
function parse_webview_message(raw: unknown): WebviewToHostMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof (raw as { type?: unknown }).type !== 'string') return null;
  return raw as WebviewToHostMessage;
}

function try_handle_style_load_error(msg: WebviewToHostMessage | null): boolean {
  if (msg?.type !== 'style_load_error') return false;
  const href = typeof msg.href === 'string' ? msg.href : '<unknown>';
  init_log.warn('plainmark.styles load failed', { href_len: href.length });
  void vscode.window.showWarningMessage(`Plainmark: failed to load style ${href}`);
  return true;
}

function try_handle_table_edit_error(msg: WebviewToHostMessage | null): boolean {
  if (msg?.type !== 'table_edit_error') return false;
  const reason = typeof msg.reason === 'string' ? msg.reason : '<unknown>';
  widget_log.error('table edit failed', { reason });
  void vscode.window.showErrorMessage(
    `Plainmark: a table edit could not be applied and was discarded (${reason})`,
  );
  return true;
}

function try_handle_sync_apply_error(msg: WebviewToHostMessage | null): boolean {
  if (msg?.type !== 'sync_apply_error') return false;
  const reason = typeof msg.reason === 'string' ? msg.reason : '<unknown>';
  sync_log.error('webview sync apply failed', { reason });
  void vscode.window.showErrorMessage(
    `Plainmark: the editor failed to apply a document update and is out of sync; edits may not be saved until the editor is reopened (${reason})`,
  );
  return true;
}

// `atob` is a global in both the Node and web extension hosts — avoids Node `Buffer` (INV-HOST-1).
function decode_base64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function read_dir_names(dir: vscode.Uri): Promise<Set<string>> {
  try {
    const entries = await vscode.workspace.fs.readDirectory(dir);
    return new Set(entries.map(([name]) => name));
  } catch {
    return new Set();
  }
}

async function handle_paste_image(
  msg: WebviewPasteImageMessage,
  document: vscode.TextDocument,
  webview: vscode.Webview,
): Promise<void> {
  const id = typeof msg.id === 'number' ? msg.id : -1;
  const reply = (body: { relative_path: string } | { error: string }): void =>
    void webview.postMessage({
      type: 'paste_image_reply',
      id,
      ...body,
    } as HostPasteImageReplyMessage);

  if (typeof msg.data !== 'string' || msg.data.length === 0 || typeof msg.mime !== 'string') {
    reply({ error: 'invalid paste payload' });
    return;
  }

  const doc_dir = compute_document_dir_uri(document.uri);
  if (!doc_dir || vscode.workspace.fs.isWritableFileSystem(document.uri.scheme) === false) {
    const warning = 'Plainmark: save this document to a folder before pasting images.';
    widget_log.warn('paste_image: no writable filesystem', { scheme: document.uri.scheme });
    void vscode.window.showWarningMessage(warning);
    reply({ error: warning });
    return;
  }

  // Every throwable step must reply from the catch — a missing reply stalls every later image paste until the webview gives up after 15 s.
  try {
    const template =
      vscode.workspace
        .getConfiguration('plainmark', document.uri)
        .get<string>('imagePasteLocation') ?? '.';
    const plan = plan_save_dir(template, document_base_name(document.uri.path));
    const ws_folder = vscode.workspace.getWorkspaceFolder(document.uri)?.uri ?? null;
    const base_uri = plan.base === 'workspace' ? (ws_folder ?? doc_dir) : doc_dir;
    const save_dir = plan.relative
      ? vscode.Uri.joinPath(base_uri, ...plan.relative.split('/'))
      : base_uri;

    const bytes = decode_base64(msg.data);
    await vscode.workspace.fs.createDirectory(save_dir);
    const name = dedupe_file_name(
      image_file_name(new Date(), msg.mime),
      await read_dir_names(save_dir),
    );
    const file_uri = vscode.Uri.joinPath(save_dir, name);
    await vscode.workspace.fs.writeFile(file_uri, bytes);
    const rel = relative_path(doc_dir.path, file_uri.path);
    widget_log.debug('paste_image: saved', { bytes: bytes.length, rel_len: rel.length });
    reply({ relative_path: rel });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    widget_log.error('paste_image: save failed', { detail });
    void vscode.window.showWarningMessage(
      `Plainmark: could not save the pasted image (${detail}).`,
    );
    reply({ error: detail });
  }
}

// Locate the tab holding `uri` opened with `viewType` — `'default'` matches the
// built-in text editor (TabInputText), any other string matches a custom
// editor (TabInputCustom) with that viewType. Returns the first match in
// active-group-first order so the toggle prefers the tab the user is on.
function find_tab_for(uri: vscode.Uri, viewType: string): vscode.Tab | null {
  const uri_string = uri.toString();
  const groups = [
    vscode.window.tabGroups.activeTabGroup,
    ...vscode.window.tabGroups.all.filter((g) => g !== vscode.window.tabGroups.activeTabGroup),
  ];
  for (const group of groups) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (viewType === 'default') {
        if (input instanceof vscode.TabInputText && input.uri.toString() === uri_string) {
          return tab;
        }
      } else if (
        input instanceof vscode.TabInputCustom &&
        input.viewType === viewType &&
        input.uri.toString() === uri_string
      ) {
        return tab;
      }
    }
  }
  return null;
}

function compute_document_dir_uri(doc_uri: vscode.Uri): vscode.Uri | null {
  // Schemes without a meaningful parent directory (e.g. `untitled:`) cannot host
  // relative-path images; webview returns null so the widget skips rendering them.
  if (doc_uri.scheme === 'untitled') return null;
  return vscode.Uri.joinPath(doc_uri, '..');
}

function try_handle_link_click(msg: WebviewToHostMessage | null, doc_uri: vscode.Uri): boolean {
  if (msg?.type !== 'link_click') return false;
  // Pure routing decision (scheme detection + relative/untitled classification)
  // lives in link_click.ts; only the vscode wiring stays here.
  const dir = compute_document_dir_uri(doc_uri);
  const decision = classify_link_click(msg.href, { has_document_dir: dir !== null });
  switch (decision.kind) {
    case 'ignore-empty':
      widget_log.debug('link_click ipc: empty href');
      return true;
    case 'ignore-fragment':
      widget_log.debug('link_click ipc: bare fragment ignored');
      return true;
    case 'open-external':
      widget_log.debug('link_click ipc: openExternal', { href_len: decision.href.length });
      attempt_open(() => vscode.env.openExternal(vscode.Uri.parse(decision.href)));
      return true;
    case 'open-file':
      // file: opens in-editor, never via the OS default-app handler (SHELL-M-3).
      widget_log.debug('link_click ipc: file scheme via vscode.open', {
        href_len: decision.href.length,
      });
      attempt_open(() =>
        vscode.commands.executeCommand('vscode.open', vscode.Uri.parse(decision.href)),
      );
      return true;
    case 'blocked-scheme':
      // Off-allowlist scheme — silent drop (SHELL-M-3); breadcrumb only.
      widget_log.debug('link_click ipc: blocked scheme', { scheme: decision.scheme });
      return true;
    case 'noop-untitled':
      widget_log.debug('link_click ipc: relative but no document dir (untitled)');
      return true;
    case 'open-workspace-relative':
      widget_log.debug('link_click ipc: vscode.open', { href_len: decision.href.length });
      // dir is non-null here — has_document_dir gated this branch.
      attempt_open(() =>
        vscode.commands.executeCommand('vscode.open', vscode.Uri.joinPath(dir!, decision.href)),
      );
      return true;
  }
}

// `Uri.parse` throws synchronously on a malformed href (`http:////x`) and the open itself can reject; both land here so neither escapes the dispatch.
function attempt_open(open: () => Thenable<unknown>): void {
  Promise.resolve()
    .then(open)
    .catch((err: unknown) =>
      widget_log.warn('link_click ipc: open failed', { detail: String(err) }),
    );
}
