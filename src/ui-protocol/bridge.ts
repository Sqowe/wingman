/**
 * UiProtocolBridge — maps pi's extension UI sub-protocol to native VS Code UI.
 *
 * Pi extensions call ctx.ui.select() / confirm() / input() / editor() — which
 * arrive as `extension_ui_request` events on stdout.  Blocking methods (select /
 * confirm / input / editor) must always be answered with a matching
 * `extension_ui_response` on stdin; leaving one unanswered deadlocks the pi
 * process.  Fire-and-forget methods (notify / setStatus / setWidget / setTitle /
 * set_editor_text) emit no response.
 *
 * See pi's docs/rpc.md §"Extension UI Protocol" for the full schema.
 */

import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { AgentTransport, RpcEvent } from '../agent/transport';
import { acceptsMultiSelectText, parseInputDialog, parseOption, parseQuestionHeader, parseTitlePreviews, shouldRouteToCard, splitTitleBlocks } from '../shared/dialog-options';
import type { InstructionFilesInfo, InstructionFileEntry, AgentMemoryInfo, AgentMemoryEntry, UiDialogMessage, UiDialogOption, UiDialogAnswerMessage } from '../shared/messages';
import { isStrictlyWithinDir } from '../shared/path-guard';
import type { WingmanViewProvider } from '../webview/provider';

// ─── Extension UI request shape ───────────────────────────────────────────────

interface BaseUiRequest {
  type: 'extension_ui_request';
  /** Unique id; must be echoed in the extension_ui_response for dialog methods. */
  id: string;
  method: string;
}

interface SelectRequest extends BaseUiRequest {
  method: 'select';
  title?: string;
  options: string[];
  timeout?: number;
}

interface ConfirmRequest extends BaseUiRequest {
  method: 'confirm';
  title?: string;
  message?: string;
  timeout?: number;
}

interface InputRequest extends BaseUiRequest {
  method: 'input';
  title?: string;
  placeholder?: string;
  timeout?: number;
}

interface EditorRequest extends BaseUiRequest {
  method: 'editor';
  title?: string;
  prefill?: string;
  timeout?: number;
}

interface NotifyRequest extends BaseUiRequest {
  method: 'notify';
  message: string;
  notifyType?: 'info' | 'warning' | 'error';
}

interface SetStatusRequest extends BaseUiRequest {
  method: 'setStatus';
  statusKey: string;
  statusText?: string;
}

interface SetWidgetRequest extends BaseUiRequest {
  method: 'setWidget';
  widgetKey: string;
  widgetLines?: string[];
  widgetPlacement?: 'aboveEditor' | 'belowEditor';
}

interface SetTitleRequest extends BaseUiRequest {
  method: 'setTitle';
  title: string;
}

interface SetEditorTextRequest extends BaseUiRequest {
  method: 'set_editor_text';
  text: string;
}

type UiRequest =
  | SelectRequest
  | ConfirmRequest
  | InputRequest
  | EditorRequest
  | NotifyRequest
  | SetStatusRequest
  | SetWidgetRequest
  | SetTitleRequest
  | SetEditorTextRequest;

// ─── Response shapes ──────────────────────────────────────────────────────────

type UiResponse =
  | { type: 'extension_ui_response'; id: string; value: string }
  | { type: 'extension_ui_response'; id: string; confirmed: boolean }
  | { type: 'extension_ui_response'; id: string; cancelled: true };

// ─── select option formatting ─────────────────────────────────────────────────

/**
 * How an option string is split into a headline and an explanation, how a
 * multi-block title is split, and the em dash separator itself all live in
 * `src/shared/dialog-options.ts` — the webview's question card must apply the
 * identical rules, so there is one copy shared by both surfaces.
 *
 * The short version of why the split exists at all: pi's `select` carries only
 * `string[]`, so a sender with both a label and a longer description has to
 * flatten them into one line, and a quick pick then truncates that line with an
 * ellipsis at ~600 px — losing exactly the explanation. Recognition is by the
 * *shape* of the payload because an `extension_ui_request` carries no tool or
 * extension name (pi docs/rpc.md §"Extension UI Requests").
 */

interface OptionPick extends vscode.QuickPickItem {
  /** The option string exactly as pi sent it — echoed back verbatim. */
  value: string;
}

/**
 * Split `"3. Label — explanation"` into a headline and a `detail` line so the
 * explanation gets a row of its own instead of sharing one with the headline.
 * Options without the separator (`"Allow"`, `"5. Type something."`) are left
 * as a plain one-line label.  Splitting is per option, never all-or-nothing:
 * a list routinely mixes both kinds.
 *
 * `value` is `raw`, never the reformatted label: senders parse their own
 * encoding back out of the option string (rpiv reads the leading `N.` and
 * treats an unrecognised answer as a dismissal).
 */
function toOptionPick(option: string): OptionPick {
  const { raw, label, description } = parseOption(option);
  if (description === undefined) return { label: raw, value: raw };
  return { label, detail: description, value: raw };
}

// ─── Question card assembly ──────────────────────────────────────────────

/**
 * Map a parsed option onto the wire shape, attaching the preview whose banner
 * named its index.
 *
 * `label` is dropped: it keeps the `"N. "` prefix a quick pick row wants, while
 * a card numbers its own rows and renders `headline`.  `raw` is carried through
 * untouched — it is the only value that may go back to pi.
 */
function toDialogOption(raw: string, previews: Record<number, string>): UiDialogOption {
  const { label: _label, ...rest } = parseOption(raw);
  const preview = rest.index !== undefined ? previews[rest.index] : undefined;
  return { ...rest, ...(preview !== undefined ? { preview } : {}) };
}

/**
 * Build a single-choice card from a `select` request.
 *
 * Previews arrive folded into the title (pi's `select` has no field for them),
 * so they are parsed out first and the remaining text becomes the question.
 */
function buildSelectCard(id: string, req: SelectRequest): UiDialogMessage {
  const { question: withoutPreviews, previews } = parseTitlePreviews(req.title ?? '');
  const { header, question } = parseQuestionHeader(withoutPreviews);
  return {
    type: 'uiDialog',
    id,
    kind: 'select',
    question,
    ...(header !== undefined ? { header } : {}),
    options: req.options.map((raw) => toDialogOption(raw, previews)),
  };
}

/**
 * Build a card from an `input` request that carries an option list, or return
 * null when the title is not a list (a plain prompt — an input box handles
 * that well).
 *
 * Two kinds of card come out of here, told apart by the request's
 * `placeholder` (see `parseInputDialog`): a multiple-choice card with
 * checkboxes, and a free-text card where the user writes the answer. The
 * latter is what a sender sends behind its "Type something." row — the option
 * list it repeats there is reference material, not a set of choices.
 */
function buildInputCard(id: string, req: InputRequest): UiDialogMessage | null {
  if (req.title === undefined) return null;
  const parsed = parseInputDialog(req.title, req.placeholder);
  if (!parsed) return null;
  const { header, question } = parseQuestionHeader(parsed.question);
  // Own text after the indices, only where the sender's placeholder states that
  // format. The sender's "enter the numbers … add '; custom answer'" text then
  // goes: next to checkboxes and a field it invites typing "1,3" into the field.
  const allowsCustomText = parsed.kind === 'multiSelect' && acceptsMultiSelectText(req.placeholder);
  return {
    type: 'uiDialog',
    id,
    kind: parsed.kind,
    question,
    ...(header !== undefined ? { header } : {}),
    options: parsed.options.map((raw) => toDialogOption(raw, {})),
    ...(allowsCustomText ? { allowsCustomText: true } : {}),
    ...(!allowsCustomText && parsed.instructions !== undefined ? { instructions: parsed.instructions } : {}),
  };
}

/** Narrow an RpcEvent to a UiRequest, or return null if it is not one. */
function asUiRequest(event: RpcEvent): UiRequest | null {
  if (event.type !== 'extension_ui_request') return null;
  // Must have id + method strings to be actionable — caller handles the null case.
  if (typeof event['id'] !== 'string' || typeof event['method'] !== 'string') return null;
  return event as unknown as UiRequest;
}

// ─── Bridge ───────────────────────────────────────────────────────────────────

/** Reserved status key — intercepted before reaching the generic status strip. */
export const INSTRUCTION_FILES_STATUS_KEY = 'wingman:instructionFiles';

/** Reserved status key for the Claude Code memory report — see claude-memory ext. */
export const CLAUDE_MEMORY_STATUS_KEY = 'wingman:claudeMemory';

/** Reserved status key for the Codex memory report — see codex-memory ext. */
export const CODEX_MEMORY_STATUS_KEY = 'wingman:codexMemory';

/**
 * Which surface a blocking `select` / `input` dialog is drawn on.
 *
 * - `auto` — the default: a card when the payload would be truncated by a quick
 *   pick (see `shouldRouteToCard`), the native widget otherwise.
 * - `quickPick` — always native, for a developer who dislikes the card.
 * - `chat` — always a card, for anyone who prefers it even for short prompts.
 *
 * Backs the `sqoweWingman.dialogStyle` setting.
 */
export type DialogStyle = 'auto' | 'quickPick' | 'chat';

export class UiProtocolBridge implements vscode.Disposable {
  private _transport: AgentTransport | undefined;
  private _provider: WingmanViewProvider | undefined;
  private _outputChannel: vscode.OutputChannel;
  private _disposed = false;
  /** Callback invoked when the reserved instructionFiles status key is received. */
  private _onInstructionFilesReport?: (info: InstructionFilesInfo | null) => void;
  /** Callback invoked when the reserved claudeMemory status key is received. */
  private _onClaudeMemoryReport?: (info: AgentMemoryInfo | null) => void;
  /** Callback invoked when the reserved codexMemory status key is received. */
  private _onCodexMemoryReport?: (info: AgentMemoryInfo | null) => void;
  /**
   * Maps pending blocking-request ids to their client-side timeout handle.
   * When the timer fires, the id value is replaced with `null` (expired) so
   * _sendResponse can detect a late response and suppress it.  The entry is
   * removed on normal response or on dispose() to prevent unbounded growth.
   *
   * Value meanings:
   *  - `ReturnType<typeof setTimeout>` — timer is still pending
   *  - `null`                          — timer already fired (request expired)
   */
  private _requestTimers = new Map<string, ReturnType<typeof setTimeout> | null>();
  /** Which surface blocking dialogs are drawn on (`sqoweWingman.dialogStyle`). */
  private _dialogStyle: DialogStyle = 'auto';

  constructor(
    outputChannel: vscode.OutputChannel,
    onInstructionFilesReport?: (info: InstructionFilesInfo | null) => void,
    onClaudeMemoryReport?: (info: AgentMemoryInfo | null) => void,
    onCodexMemoryReport?: (info: AgentMemoryInfo | null) => void,
  ) {
    this._outputChannel = outputChannel;
    this._onInstructionFilesReport = onInstructionFilesReport;
    this._onClaudeMemoryReport = onClaudeMemoryReport;
    this._onCodexMemoryReport = onCodexMemoryReport;
  }

  public setTransport(transport: AgentTransport | undefined): void {
    this._transport = transport;
  }

  public setProvider(provider: WingmanViewProvider): void {
    this._provider = provider;
  }

  /**
   * Set the surface blocking dialogs are drawn on. Applies to dialogs opened
   * from now on; one already on screen is left alone.
   */
  public setDialogStyle(style: DialogStyle): void {
    this._dialogStyle = style;
  }

  /**
   * Attempt to handle an event as an extension_ui_request.
   * Returns true if the event was consumed (should NOT be forwarded to the webview).
   * Returns false if the event is not a UI request (caller should forward normally).
   */
  public handleEvent(event: RpcEvent): boolean {
    // Consume ALL extension_ui_request events — even malformed ones — so they
    // never leak to the webview. Malformed events without id/method cannot be
    // answered, so we log and return immediately without sending a response.
    if (event.type !== 'extension_ui_request') return false;

    const req = asUiRequest(event);
    if (!req) {
      this._outputChannel.appendLine(
        `[UiProtocolBridge] malformed extension_ui_request (missing id or method) — consumed but not answered`,
      );
      return true;
    }

    // Log blocking dialog requests (useful for diagnostics); skip fire-and-forget
    // methods (setStatus/setWidget/setTitle/set_editor_text) to avoid log spam
    // during frequent status updates.
    const BLOCKING_METHODS = new Set(['select', 'confirm', 'input', 'editor']);
    if (BLOCKING_METHODS.has(req.method)) {
      this._outputChannel.appendLine(
        `[UiProtocolBridge] ${req.method} (id=${req.id})`,
      );
    }

    switch (req.method) {
      case 'select':
        this._scheduleRequestTimeout(req);
        void this._handleSelect(req).catch((err) => {
          this._outputChannel.appendLine(`[UiProtocolBridge] select error: ${String(err)}`);
          this._sendCancelled(req.id);
        });
        return true;
      case 'confirm':
        this._scheduleRequestTimeout(req);
        void this._handleConfirm(req).catch((err) => {
          this._outputChannel.appendLine(`[UiProtocolBridge] confirm error: ${String(err)}`);
          this._sendCancelled(req.id);
        });
        return true;
      case 'input':
        this._scheduleRequestTimeout(req);
        void this._handleInput(req).catch((err) => {
          this._outputChannel.appendLine(`[UiProtocolBridge] input error: ${String(err)}`);
          this._sendCancelled(req.id);
        });
        return true;
      case 'editor':
        this._scheduleRequestTimeout(req);
        void this._handleEditor(req).catch((err) => {
          this._outputChannel.appendLine(`[UiProtocolBridge] editor error: ${String(err)}`);
          this._sendCancelled(req.id);
        });
        return true;
      case 'notify':
        this._handleNotify(req);
        return true;
      case 'setStatus':
        this._handleSetStatus(req);
        return true;
      case 'setWidget':
        this._handleSetWidget(req);
        return true;
      case 'setTitle':
        this._handleSetTitle(req);
        return true;
      // pi's pasteToEditor() delegates to setEditorText() on the agent side
      // and emits set_editor_text over the wire — no separate method name.
      case 'set_editor_text':
        this._handleSetEditorText(req);
        return true;
      default:
        // Unknown method — consume so it doesn't reach the webview.
        // If the request has an id it may be a blocking dialog method from a
        // newer pi protocol version; send cancelled to prevent a pi deadlock.
        this._outputChannel.appendLine(
          `[UiProtocolBridge] unknown UI method "${(req as BaseUiRequest).method}" — sending cancelled response to prevent deadlock`,
        );
        this._sendCancelled((req as BaseUiRequest).id);
        return true;
    }
  }

  public dispose(): void {
    this._disposed = true;
    // Clear all pending request timers to prevent post-dispose callbacks.
    for (const [, handle] of this._requestTimers) {
      if (handle !== null) clearTimeout(handle);
    }
    this._requestTimers.clear();
    this._transport = undefined;
    this._provider = undefined;
  }

  // ─── Blocking dialog methods ───────────────────────────────────────────────

  /**
   * Whether a `select` payload should be drawn as an in-chat card.
   *
   * `auto` defers to the payload's shape (`shouldRouteToCard`), so short prompts
   * such as `bash-restrictions`' Allow once / Deny stay on the quick pick where
   * they are answered in a keystroke.
   */
  private _prefersCard(options: readonly string[]): boolean {
    if (this._dialogStyle === 'quickPick') return false;
    if (this._dialogStyle === 'chat') return true;
    return shouldRouteToCard(options);
  }

  /**
   * Put a question card in the chat and answer pi with the result.
   *
   * Returns true when the request has been answered (so the caller must not open
   * a native dialog), false when the card could not be shown and the caller
   * should fall back. A card the user dismisses still counts as answered —
   * dismissal is a real answer, and senders read it as cancelling the whole
   * questionnaire.
   */
  private async _askViaCard(card: UiDialogMessage): Promise<boolean> {
    // Guard the call itself, not just its result: an older/partial provider (or a
    // test double) may not implement postUiDialog at all, and a throw here must
    // degrade to the quick pick rather than leave pi blocked.
    let pending: Promise<UiDialogAnswerMessage> | undefined;
    try {
      pending = this._provider?.postUiDialog?.(card);
    } catch (err) {
      this._outputChannel.appendLine(
        `[UiProtocolBridge] postUiDialog(${card.id}) threw — falling back to the native dialog: ${String(err)}`,
      );
      return false;
    }
    if (!pending) return false;

    const answer = await pending;

    // The bridge may have been torn down while the card was open. _sendResponse
    // would drop the write anyway, but returning true keeps the caller from
    // opening a native dialog against a dead transport.
    if (this._disposed) return true;

    // A card drawn here is answered with text or dismissed; anything else
    // cannot answer it, and pi is told the question was cancelled rather
    // than given a value that is not one.
    if (typeof answer.value === 'string') {
      this._sendResponse({ type: 'extension_ui_response', id: card.id, value: answer.value });
    } else {
      this._sendResponse({ type: 'extension_ui_response', id: card.id, cancelled: true });
    }
    return true;
  }

  /**
   * `select` renders as a quick pick.  The one accommodation for senders whose
   * text does not fit the widget's single-line rows: an option's explanation
   * (see OPTION_DETAIL_SEPARATOR in src/shared/dialog-options.ts) moves to the
   * row's own `detail` line rather
   * than sharing one with the headline.
   *
   * The title is shown exactly as pi sent it.  Two attempts to squeeze more
   * text out of the widget were tried and taken back out, because each made the
   * dialog worse in practice — the highlighted option's full explanation in the
   * title (it repeated the row right below it) and a second title block in the
   * placeholder (it read as already-typed text and vanished on filtering).
   * Both are recorded in docs/design/in-chat-question-cards.md §8.  A quick pick
   * row cannot be multi-line (microsoft/vscode#153095, open since 2022) and the
   * title collapses its own newlines; removing that ceiling needs the in-chat
   * question cards, not another corner of this widget.
   */
  private async _handleSelect(req: SelectRequest): Promise<void> {
    // Try the card first when the payload (or the setting) calls for it. A
    // `undefined` return means the webview cannot show it, so fall through to
    // the quick pick rather than blocking pi.
    if (this._prefersCard(req.options)) {
      const answered = await this._askViaCard(buildSelectCard(req.id, req));
      if (answered) return;
    }

    const items = req.options.map(toOptionPick);

    let picked: string | undefined;
    try {
      picked = await new Promise<string | undefined>((resolve) => {
        const pick = vscode.window.createQuickPick<OptionPick>();
        pick.title = req.title ?? 'Select an option';
        pick.items = items;
        pick.ignoreFocusOut = true;
        // The explanation lives on `detail`, so let typing filter on it too.
        pick.matchOnDetail = true;

        let accepted: string | undefined;
        pick.onDidAccept(() => {
          accepted = pick.selectedItems[0]?.value;
          pick.hide();
        });
        // Fires on accept as well as on dismissal — the single resolve point,
        // so the promise settles exactly once either way.
        pick.onDidHide(() => {
          pick.dispose();
          resolve(accepted);
        });
        pick.show();
      });
    } catch {
      // Quick pick creation should not throw, but guard defensively.
    }

    if (this._disposed) return; // transport gone while dialog was open

    if (picked !== undefined) {
      this._sendResponse({ type: 'extension_ui_response', id: req.id, value: picked });
    } else {
      // User dismissed / Escape — pi must still get a response.
      this._sendResponse({ type: 'extension_ui_response', id: req.id, cancelled: true });
    }
  }

  private async _handleConfirm(req: ConfirmRequest): Promise<void> {
    // pi sends `title` as the headline ("Clear session?") and `message` as the
    // supporting detail ("All messages will be lost."). In a VS Code modal the
    // first arg is the bold primary line and `detail` is the smaller text below,
    // so map title → primary and message → detail. Fall back to whichever is
    // present when only one is given.
    const primary = req.title ?? req.message ?? 'Confirm?';
    const detail = req.title && req.message ? req.message : undefined;
    let result: string | undefined;
    try {
      result = await vscode.window.showWarningMessage(
        primary,
        { modal: true, detail },
        'Yes',
        'No',
      );
    } catch {
      // Defensive — showWarningMessage should not throw.
    }

    if (this._disposed) return;

    if (result === 'Yes') {
      this._sendResponse({ type: 'extension_ui_response', id: req.id, confirmed: true });
    } else if (result === 'No') {
      this._sendResponse({ type: 'extension_ui_response', id: req.id, confirmed: false });
    } else {
      // Dismissed without selecting — treat as cancelled (pi maps cancel → false for confirm).
      this._sendResponse({ type: 'extension_ui_response', id: req.id, cancelled: true });
    }
  }

  /**
   * `input` renders as an input box.  Its title is one line and collapses
   * newlines, so a title built from several blocks — rpiv's multiple choice
   * sends the question, the option list and "enter the numbers, comma-separated"
   * as one string — arrives as a single centred run of text.  Everything after
   * the first block moves to `prompt`, which renders below the box and wraps
   * without a height limit, so there is no length cap here.  The sender's own
   * placeholder stays in the box, where the user types.
   */
  private async _handleInput(req: InputRequest): Promise<void> {
    // Multiple choice arrives here, not as a `select`: the sender packs the
    // question, the numbered option list and "enter the numbers,
    // comma-separated" into one title.  A successfully parsed option list is
    // itself the routing signal — no length heuristic is applied.  No quick
    // input surface in VS Code honours a line break, so the option list always
    // collapses into one run of text there, and the user is asked to type
    // numbers for a list they cannot read (design doc §8).  That holds however
    // short the individual options are, which is why `shouldRouteToCard` (built
    // for a quick pick's row width) does not apply here.
    //
    // The same request shape also carries a sender's free-text follow-up (the
    // one behind its "Type something." row), which is told apart by the
    // request's placeholder — see `parseInputDialog`.  It gets a card with a
    // text field rather than checkboxes: the sender wants prose, and checkboxes
    // would make it read the reply as free text anyway.
    if (this._dialogStyle !== 'quickPick') {
      const card = buildInputCard(req.id, req);
      if (card) {
        const answered = await this._askViaCard(card);
        if (answered) return;
      }
    }

    const blocks = req.title === undefined ? undefined : splitTitleBlocks(req.title);

    let value: string | undefined;
    try {
      value = await vscode.window.showInputBox({
        title: blocks?.head ?? req.title,
        prompt: blocks?.rest,
        placeHolder: req.placeholder,
        ignoreFocusOut: true,
      });
    } catch {
      // Defensive.
    }

    if (this._disposed) return;

    if (value !== undefined) {
      this._sendResponse({ type: 'extension_ui_response', id: req.id, value });
    } else {
      this._sendResponse({ type: 'extension_ui_response', id: req.id, cancelled: true });
    }
  }

  /**
   * `editor` requests a multi-line editor.  VS Code has no built-in multi-line
   * input box, so we open a temporary document, let the user edit, and read the
   * text when they confirm via a quick-pick prompt.  This keeps the UI native
   * and avoids any webview round-trip.
   *
   * The scratch document is backed by a **temp file on disk** (not an untitled
   * doc): an untitled doc is dirty as soon as it has content, and closing a
   * dirty untitled editor pops a "Save changes?" prompt.  A file-backed doc can
   * be reverted to a clean state and then closed silently (see _closeEditorDoc).
   *
   * Timeouts are handled by `_scheduleRequestTimeout` / `_sendResponse`: pi
   * auto-resolves on its end after the deadline, and `_sendResponse` suppresses
   * any late response from the bridge to prevent a protocol double-response.
   */
  private async _handleEditor(req: EditorRequest): Promise<void> {
    // Sanitise the request id for use in a filename (pi ids are uuids, but be
    // defensive against any stray path characters).
    const safeId = req.id.replace(/[^a-zA-Z0-9_-]/g, '_');
    const tmpUri = vscode.Uri.file(path.join(os.tmpdir(), `wingman-editor-${safeId}.txt`));

    let doc: vscode.TextDocument | undefined;
    try {
      await vscode.workspace.fs.writeFile(tmpUri, Buffer.from(req.prefill ?? '', 'utf8'));
      doc = await vscode.workspace.openTextDocument(tmpUri);
      await vscode.window.showTextDocument(doc, { preview: false });

      // Prompt the user to confirm or cancel via a quick-pick overlay.
      const action = await vscode.window.showQuickPick(['Submit', 'Cancel'], {
        title: req.title ?? 'Edit text — choose Submit when done',
        ignoreFocusOut: true,
      });

      if (this._disposed) return;

      if (action === 'Submit') {
        this._sendResponse({ type: 'extension_ui_response', id: req.id, value: doc.getText() });
      } else {
        this._sendResponse({ type: 'extension_ui_response', id: req.id, cancelled: true });
      }
    } finally {
      if (doc) await this._closeEditorDoc(doc);
      // Best-effort temp-file cleanup (the editor is closed by now). The file
      // may never have been created if writeFile threw — ignore that case.
      try {
        await vscode.workspace.fs.delete(tmpUri);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Reveal, revert, and close a temp editor document without triggering a
   * "Save changes?" prompt.  Reverting a *file-backed* doc reloads it from disk
   * (discarding the in-memory edits we have already captured), leaving the
   * editor clean so `closeActiveEditor` is silent.  All steps are best-effort —
   * failures are logged, never thrown.
   */
  private async _closeEditorDoc(doc: vscode.TextDocument): Promise<void> {
    try {
      if (doc.isClosed) {
        this._outputChannel.appendLine('[UiProtocolBridge] editor doc already closed — skipping close');
        return;
      }
      // Re-reveal so the temp doc is the active editor even if the user switched
      // away during the dialog, then revert any unsaved edits before closing.
      await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false });
      if (doc.isDirty) {
        await vscode.commands.executeCommand('workbench.action.revertActiveEditor');
      }
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    } catch (err) {
      this._outputChannel.appendLine(`[UiProtocolBridge] could not close temp editor doc: ${String(err)}`);
    }
  }

  // ─── Fire-and-forget display methods ──────────────────────────────────────

  private _handleNotify(req: NotifyRequest): void {
    const msg = req.message;
    switch (req.notifyType) {
      case 'warning':
        void vscode.window.showWarningMessage(msg);
        break;
      case 'error':
        void vscode.window.showErrorMessage(msg);
        break;
      default:
        void vscode.window.showInformationMessage(msg);
    }
  }

  private _handleSetStatus(req: SetStatusRequest): void {
    // Reserved key: parse and route to the instructionFiles callback instead of
    // the generic status strip, so it never appears in the webview's UI status.
    if (req.statusKey === INSTRUCTION_FILES_STATUS_KEY) {
      if (!this._onInstructionFilesReport) return;
      try {
        const parsed = JSON.parse(req.statusText ?? 'null') as Record<string, unknown> | null;
        if (
          parsed &&
          typeof parsed === 'object' &&
          !parsed['unsupported'] &&
          !parsed['error'] &&
          Array.isArray(parsed['files'])
        ) {
          const VALID_ROLES = new Set(['context', 'systemPrompt', 'appendSystemPrompt', 'customPrompt']);
          const VALID_SCOPES = new Set(['global', 'project', null]);
          const validEntries = (parsed['files'] as unknown[]).filter(
            (e): e is InstructionFileEntry =>
              !!e &&
              typeof e === 'object' &&
              VALID_ROLES.has((e as Record<string, unknown>)['role'] as string) &&
              VALID_SCOPES.has((e as Record<string, unknown>)['scope'] as string | null) &&
              ((e as Record<string, unknown>)['path'] === null ||
                typeof (e as Record<string, unknown>)['path'] === 'string'),
          );
          this._onInstructionFilesReport({ files: validEntries });
        } else {
          if (parsed?.['error']) {
            this._outputChannel.appendLine(
              `[UiProtocolBridge] instructionFiles extension handler error: ${String(parsed['error'])}`,
            );
          } else if (parsed?.['unsupported']) {
            this._outputChannel.appendLine(
              '[UiProtocolBridge] instructionFiles: getSystemPromptOptions() not available on this pi version',
            );
          }
          this._onInstructionFilesReport(null);
        }
      } catch (err) {
        this._outputChannel.appendLine(
          `[UiProtocolBridge] instructionFiles: malformed JSON in setStatus payload: ${String(err)}`,
        );
        this._onInstructionFilesReport(null);
      }
      return;
    }

    // Reserved keys: parse and route to the memory callbacks (see the
    // bundled claude-memory / codex-memory extensions). Malformed/absent
    // payload -> null. Both use the same payload contract, so one shared
    // parser serves both.
    const memoryCallback =
      req.statusKey === CLAUDE_MEMORY_STATUS_KEY
        ? this._onClaudeMemoryReport
        : req.statusKey === CODEX_MEMORY_STATUS_KEY
          ? this._onCodexMemoryReport
          : undefined;
    // Reserved keys are always consumed — even without a callback — so they
    // never leak to the generic status strip.
    if (
      req.statusKey === CLAUDE_MEMORY_STATUS_KEY ||
      req.statusKey === CODEX_MEMORY_STATUS_KEY
    ) {
      if (memoryCallback) {
        memoryCallback(this._parseAgentMemoryPayload(req.statusText, req.statusKey));
      }
      return;
    }

    this._provider?.postUiStatus(req.statusKey, req.statusText ?? null);
  }

  /**
   * Parse and validate a shared agent-memory setStatus payload
   * (`{ dir, count, files }` or `null`). `dir` must be absolute; each file
   * entry must have an absolute path strictly inside `dir`; `count` is
   * clamped to a non-negative integer never below the kept entries. This is
   * UI-render hygiene and defence-in-depth — the provider still enforces a
   * symlink-safe guard before actually opening anything.
   */
  private _parseAgentMemoryPayload(
    rawText: string | undefined,
    statusKey: string,
  ): AgentMemoryInfo | null {
    try {
      const parsed = JSON.parse(rawText ?? 'null') as Record<string, unknown> | null;
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed['dir'] === 'string' &&
        path.isAbsolute(parsed['dir'] as string) &&
        Array.isArray(parsed['files'])
      ) {
        const dir = parsed['dir'] as string;
        const resolvedDir = path.resolve(dir);
        const validFiles = (parsed['files'] as unknown[]).filter(
          (e): e is AgentMemoryEntry => {
            if (!e || typeof e !== 'object') return false;
            const entry = e as Record<string, unknown>;
            if (typeof entry['path'] !== 'string' || typeof entry['title'] !== 'string') return false;
            if (!path.isAbsolute(entry['path'])) return false;
            return isStrictlyWithinDir(resolvedDir, entry['path']);
          },
        );
        // `count` is the true total from the extension (the transmitted list
        // is capped). Sanitize across the process trust boundary.
        const rawCount = Number(parsed['count']);
        const reported = Number.isFinite(rawCount)
          ? Math.max(validFiles.length, Math.max(0, Math.floor(rawCount)))
          : validFiles.length;
        return {
          // Forward the canonical dir so what the UI displays matches what the
          // host guard validates against.
          dir: resolvedDir,
          count: reported,
          files: validFiles,
        };
      }
      return null;
    } catch (err) {
      this._outputChannel.appendLine(
        `[UiProtocolBridge] ${statusKey}: malformed JSON in setStatus payload: ${String(err)}`,
      );
      return null;
    }
  }

  private _handleSetWidget(req: SetWidgetRequest): void {
    this._provider?.postUiWidget(
      req.widgetKey,
      req.widgetLines ?? null,
      req.widgetPlacement ?? 'aboveEditor',
    );
  }

  private _handleSetTitle(req: SetTitleRequest): void {
    this._provider?.postUiTitle(req.title);
  }

  private _handleSetEditorText(req: SetEditorTextRequest): void {
    this._provider?.postUiSetEditorText(req.text);
  }

  // ─── Response writer ───────────────────────────────────────────────────────

  /**
   * If the request carries a `timeout` (ms), register a client-side deadline.
   * When it fires, the entry is marked `null` (expired) so that a late user
   * interaction does not send a double-response.  The handle is cleared on
   * normal response completion via `_clearRequestTimer`.
   */
  private _scheduleRequestTimeout(req: SelectRequest | ConfirmRequest | InputRequest | EditorRequest): void {
    if (!req.timeout || req.timeout <= 0) return;
    const handle = setTimeout(() => {
      if (this._disposed) return; // bridge gone — nothing to do
      this._requestTimers.set(req.id, null); // mark as expired
      this._outputChannel.appendLine(
        `[UiProtocolBridge] request ${req.id} (${req.method}) timed out after ${req.timeout}ms — late response will be suppressed`,
      );
      // Withdraw any question card for this request so it stops accepting input
      // and leaves a note that the question expired.  Settling its promise here
      // is deliberate: pi has already auto-resolved its own side, and the `null`
      // marker set above makes `_sendResponse` drop the resulting response.  The
      // alternative — leaving the promise dangling — would retain the awaiting
      // frame in `_askViaCard` and risk a late resolve *after* the marker's own
      // cleanup below, which would then reach pi as a second response.
      this._provider?.cancelPendingDialog(req.id, 'timeout');
      // Schedule a secondary cleanup so the null entry doesn't accumulate
      // indefinitely when the user never interacts after the deadline.
      // 10 seconds is generous: if the user responds within that window we
      // suppress; after that we just clean up regardless.
      setTimeout(() => {
        if (this._requestTimers.get(req.id) === null) {
          this._requestTimers.delete(req.id);
        }
      }, 10_000);
    }, req.timeout);
    this._requestTimers.set(req.id, handle);
  }

  /** Cancel and remove the pending timer for a request id (call before sending a response). */
  private _clearRequestTimer(id: string): void {
    const handle = this._requestTimers.get(id);
    if (handle !== undefined) {
      if (handle !== null) clearTimeout(handle);
      this._requestTimers.delete(id);
    }
  }

  /**
   * Write an `extension_ui_response` directly to the transport's stdin.
   * Uses `sendRaw` so no response tracking or timeout is added — the response
   * framing is already complete as-is.
   */
  private _sendResponse(response: UiResponse): void {
    // Check if this request's deadline has already fired (timer entry = null means expired).
    if (this._requestTimers.has(response.id) && this._requestTimers.get(response.id) === null) {
      this._outputChannel.appendLine(
        `[UiProtocolBridge] late response for id=${response.id} suppressed (request already timed out)`,
      );
      this._requestTimers.delete(response.id); // clean up
      return;
    }
    // Cancel and clean up any pending timer for this request before sending.
    this._clearRequestTimer(response.id);
    if (!this._transport?.isRunning) {
      this._outputChannel.appendLine(
        `[UiProtocolBridge] cannot send response for id=${response.id}: transport not running`,
      );
      return;
    }
    try {
      this._transport.sendRaw(response);
    } catch (err) {
      this._outputChannel.appendLine(
        `[UiProtocolBridge] sendResponse failed: ${String(err)}`,
      );
    }
  }

  /** Convenience: send a cancelled response by id (used in .catch() paths). */
  private _sendCancelled(id: string): void {
    this._sendResponse({ type: 'extension_ui_response', id, cancelled: true });
  }
}
