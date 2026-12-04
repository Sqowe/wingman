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
import type { InstructionFilesInfo, InstructionFileEntry, AgentMemoryInfo, AgentMemoryEntry, UiDialogMessage, UiDialogOption, UiDialogAnswerValue } from '../shared/messages';
import { isStrictlyWithinDir } from '../shared/path-guard';
import type { WingmanViewProvider } from '../webview/provider';
import { DialogBroker, type DialogOutcome } from './dialog-broker';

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

/** A request pi blocks on until it is answered. */
type BlockingRequest = SelectRequest | ConfirmRequest | InputRequest | EditorRequest;

type UiRequest =
  | BlockingRequest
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
 * A request whose payload calls for a card (`shouldRouteToCard`) was written
 * for one: previews arrive folded into the title (pi's `select` has no field
 * for them), so they are parsed out first and the remaining text becomes the
 * question, drawn as markdown.
 *
 * Any other `select` was written for a quick pick, whose title is plain text —
 * `bash-restrictions`' permission prompt puts the command it asks about there.
 * Its card shows the title exactly, as plain text (`plainText`): read as
 * markdown, a `*` or a `_` in the command would change what the user is asked
 * to approve.
 */
function buildSelectCard(id: string, req: SelectRequest): UiDialogMessage {
  if (!shouldRouteToCard(req.options)) {
    return {
      type: 'uiDialog',
      id,
      kind: 'select',
      question: req.title ?? 'Select an option',
      options: req.options.map((raw) => toDialogOption(raw, {})),
      plainText: true,
    };
  }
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

/**
 * Build the card of a plain `input` — one whose title carries no option list.
 *
 * VS Code shows it in an input box; the card is for the phones, where there is
 * no input box (design doc §7.5). Plain text, like the box's title.
 */
function buildPlainInputCard(id: string, req: InputRequest): UiDialogMessage {
  return {
    type: 'uiDialog',
    id,
    kind: 'text',
    question: req.title ?? 'Enter a value',
    options: [],
    plainText: true,
    ...(req.placeholder !== undefined ? { placeholder: req.placeholder } : {}),
  };
}

/**
 * Build the card of a `confirm`: Yes or No.
 *
 * pi sends `title` as the headline and `message` as the detail; the card shows
 * them in that order, one paragraph each — the modal's primary line and its
 * smaller text below.
 */
function buildConfirmCard(id: string, req: ConfirmRequest): UiDialogMessage {
  const { primary, detail } = confirmText(req);
  return {
    type: 'uiDialog',
    id,
    kind: 'confirm',
    question: detail !== undefined ? `${primary}\n\n${detail}` : primary,
    options: [],
    plainText: true,
  };
}

/** Build the card of an `editor`: a multi-line field that starts with `prefill`. */
function buildEditorCard(id: string, req: EditorRequest): UiDialogMessage {
  return {
    type: 'uiDialog',
    id,
    kind: 'editor',
    question: req.title ?? 'Edit the text',
    options: [],
    plainText: true,
    prefill: req.prefill ?? '',
  };
}

/**
 * The card of a blocking request — the question as every surface draws it.
 *
 * `cardShaped` says whether the payload was written for a card. Only such a
 * request may be drawn as a card in the panel when Remote Control is off; any
 * other is shown in VS Code's own dialog, as it always was, and its card is
 * for the phones (and, for `confirm`, for the panel while Remote Control runs).
 */
function buildCard(req: BlockingRequest): { card: UiDialogMessage; cardShaped: boolean } {
  const expiresAt = req.timeout !== undefined && req.timeout > 0 ? Date.now() + req.timeout : undefined;
  let built: { card: UiDialogMessage; cardShaped: boolean };
  switch (req.method) {
    case 'select':
      built = { card: buildSelectCard(req.id, req), cardShaped: shouldRouteToCard(req.options) };
      break;
    case 'input': {
      const card = buildInputCard(req.id, req);
      built = card ? { card, cardShaped: true } : { card: buildPlainInputCard(req.id, req), cardShaped: false };
      break;
    }
    case 'confirm':
      built = { card: buildConfirmCard(req.id, req), cardShaped: false };
      break;
    case 'editor':
      built = { card: buildEditorCard(req.id, req), cardShaped: false };
      break;
  }
  if (expiresAt !== undefined) built.card.expiresAt = expiresAt;
  return built;
}

/** VS Code's own dialogs, as a place that answers a question. */
const NATIVE = { place: 'native' } as const;

/** The two answers of a `confirm`, as its modal and its quick pick offer them. */
const CONFIRM_YES = 'Yes';
const CONFIRM_NO = 'No';
const CONFIRM_PICKS: OptionPick[] = [
  { label: CONFIRM_YES, value: CONFIRM_YES },
  { label: CONFIRM_NO, value: CONFIRM_NO },
];

/**
 * A `confirm`'s headline and detail. pi sends `title` as the headline and
 * `message` as the detail; whichever is present is the headline when only
 * one is given.
 */
function confirmText(req: ConfirmRequest): { primary: string; detail: string | undefined } {
  return {
    primary: req.title ?? req.message ?? 'Confirm?',
    detail: req.title && req.message ? req.message : undefined,
  };
}

/**
 * pi's response to an answer.
 *
 * The broker accepts only an answer that fits the question, so the fallbacks
 * here are never taken; they keep a value that is not one from ever
 * reaching pi.
 */
function toResponse(req: BlockingRequest, answer: UiDialogAnswerValue): UiResponse {
  const cancelled: UiResponse = { type: 'extension_ui_response', id: req.id, cancelled: true };
  if (answer.cancelled === true) return cancelled;
  if (req.method === 'confirm') {
    return typeof answer.confirmed === 'boolean'
      ? { type: 'extension_ui_response', id: req.id, confirmed: answer.confirmed }
      : cancelled;
  }
  return typeof answer.value === 'string' ? { type: 'extension_ui_response', id: req.id, value: answer.value } : cancelled;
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
  /**
   * The owner of every blocking question while it is open — whatever shows
   * it, the first answer wins (design doc §7.2). The provider is handed the
   * same broker: the panel's card and the phones' cards are its places, and
   * their answers reach the broker through it.
   */
  private readonly _broker: DialogBroker;
  /**
   * Which pi the questions belong to. It moves on whenever that pi is gone —
   * the transport replaced, pi stopped, the bridge disposed — and a question
   * remembers the one it was asked under: an answer settled a moment before
   * pi went must not be written to the pi that came after it, under an id it
   * never gave.
   */
  private _generation = 0;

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
    this._broker = new DialogBroker((line) => this._outputChannel.appendLine(line));
  }

  /**
   * The pi process the questions are answered to.
   *
   * A transport that changes — pi restarted, or torn down — takes the
   * questions of the old one with it: they were asked by a process that is
   * gone, and an answer must not reach the new one under an id it never
   * gave (design doc §7.4).
   */
  public setTransport(transport: AgentTransport | undefined): void {
    if (transport !== this._transport) this._endQuestions('agentStopped');
    this._transport = transport;
  }

  public setProvider(provider: WingmanViewProvider): void {
    this._provider = provider;
    // Guarded: a partial provider (a test double) may not implement it.
    provider.setDialogBroker?.(this._broker);
  }

  /**
   * pi has gone — it exited, or crashed. Every question it asked is taken
   * back from wherever it is shown: nobody is left to answer it to.
   */
  public agentStopped(): void {
    this._endQuestions('agentStopped');
  }

  private _endQuestions(reason: 'agentStopped'): void {
    this._generation += 1;
    const ended = this._broker.endAll(reason);
    if (ended > 0) {
      this._outputChannel.appendLine(`[UiProtocolBridge] ${ended} open question(s) taken back: the agent stopped`);
    }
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
      case 'confirm':
      case 'input':
      case 'editor':
        this._ask(req);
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
    // Every open question is taken back before the bridge goes: a dialog
    // left on screen would be answered into nothing.
    this._endQuestions('agentStopped');
    this._disposed = true;
    // Clear all pending request timers to prevent post-dispose callbacks.
    for (const [, handle] of this._requestTimers) {
      if (handle !== null) clearTimeout(handle);
    }
    this._requestTimers.clear();
    this._transport = undefined;
    this._provider = undefined;
  }

  // ─── Blocking questions ────────────────────────────────────────────────────

  /**
   * Ask one of pi's blocking questions everywhere it belongs, and answer pi
   * once (design doc §7.2).
   *
   * The question is opened in the broker. The phones are offered its card
   * whatever VS Code shows — a permission prompt is the reason Remote Control
   * exists. VS Code shows it as it always did — a card in the chat, or one of
   * its own dialogs — with one exception: a `confirm` is a card while Remote
   * Control runs, because the modal cannot be taken back once a phone has
   * answered. The first answer from any of them is the one pi gets.
   */
  private _ask(req: BlockingRequest): void {
    this._scheduleRequestTimeout(req);
    const { card, cardShaped } = buildCard(req);
    const generation = this._generation;
    void this._broker.open(card).then((outcome) => this._answerPi(req, outcome, generation));
    try {
      this._provider?.offerDialogToPhones?.(card);
    } catch (err) {
      this._outputChannel.appendLine(
        `[UiProtocolBridge] offering ${req.method} (id=${req.id}) to the phones failed: ${String(err)}`,
      );
    }
    void this._showInVsCode(req, card, cardShaped).catch((err) => {
      this._outputChannel.appendLine(`[UiProtocolBridge] ${req.method} error: ${String(err)}`);
      // VS Code could not show the question; pi is answered all the same,
      // with a cancellation, as it always was.
      this._broker.settle(req.id, { cancelled: true }, NATIVE);
    });
  }

  /**
   * Write pi's one answer — or nothing, when pi is not waiting for one.
   *
   * A question that ended without an answer is answered only when pi still
   * waits: a replaced session is told the question was cancelled, as before
   * the broker. A question that timed out was answered by pi itself (the
   * expired marker stays, for the late-response check in `_sendResponse`),
   * and one whose pi is gone (`agentStopped`, or a later generation) has
   * nobody to answer to.
   */
  private _answerPi(req: BlockingRequest, outcome: DialogOutcome, generation: number): void {
    if (this._disposed) return;
    // The pi that asked is gone — even when the answer won before it went:
    // the transport now is another pi's, and nobody is left to answer to.
    if (generation !== this._generation) {
      this._clearRequestTimer(req.id);
      return;
    }
    if (outcome.kind === 'ended') {
      if (outcome.reason === 'sessionReset') this._sendCancelled(req.id);
      return;
    }
    this._sendResponse(toResponse(req, outcome.answer));
  }

  /**
   * Show the question in VS Code, the way VS Code has always shown it.
   *
   * Resolves when VS Code's part is done: answered, taken back, or handed to
   * the panel's card — whose answer reaches the broker through the provider.
   */
  private async _showInVsCode(req: BlockingRequest, card: UiDialogMessage, cardShaped: boolean): Promise<void> {
    switch (req.method) {
      case 'select':
        // A card when the payload (or the setting) calls for one, and the
        // panel can show it; the quick pick otherwise — the fallback that
        // always works.
        if (this._prefersCard(req.options) && this._showCard(card)) return;
        return this._askViaQuickPick(req.id, req.options.map(toOptionPick), req.title ?? 'Select an option', undefined, (value) => ({ value }));
      case 'input':
        // Multiple choice and the free-text follow-up arrive here, not as a
        // `select` (see `buildInputCard`); a successfully parsed option list
        // is itself the routing signal. A plain prompt keeps its input box.
        if (cardShaped && this._dialogStyle !== 'quickPick' && this._showCard(card)) return;
        return this._askViaInputBox(req);
      case 'confirm': {
        if (!this._provider?.isRemoteRunning?.()) return this._askViaModal(req);
        if (this._showCard(card)) return;
        // The panel cannot show it, and the modal could not be taken back
        // once a phone has answered: a Yes / No quick pick can.
        const { primary, detail } = confirmText(req);
        return this._askViaQuickPick(req.id, CONFIRM_PICKS, primary, detail, (value) => ({ confirmed: value === CONFIRM_YES }));
      }
      case 'editor':
        return this._askViaEditor(req);
    }
  }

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
   * Put the question's card in the chat panel.
   *
   * False when the panel cannot show it — no webview, or one that has not
   * signalled `ready` — and VS Code's own dialog is used instead
   * (docs/design/in-chat-question-cards.md §3). The call itself is guarded: a
   * throw here must degrade to the native dialog rather than leave pi blocked.
   */
  private _showCard(card: UiDialogMessage): boolean {
    try {
      return this._provider?.showDialogCard?.(card) === true;
    } catch (err) {
      this._outputChannel.appendLine(
        `[UiProtocolBridge] showDialogCard(${card.id}) threw — falling back to the native dialog: ${String(err)}`,
      );
      return false;
    }
  }

  /**
   * An answer from one of VS Code's own dialogs.
   *
   * The broker does not bound what these dialogs answer, and each answers
   * its question's kind — so a refusal is a fault in this file, not the
   * user's. The dialog has closed by then, and nothing would ask again: the
   * question is answered as cancelled rather than left open, with pi
   * waiting for an answer no surface may be offering any more.
   */
  private _settleNative(id: string, answer: UiDialogAnswerValue): void {
    const result = this._broker.settle(id, answer, NATIVE);
    if (result.status === 'settled') return;
    if (result.status === 'refused') {
      this._outputChannel.appendLine(
        `[UiProtocolBridge] the answer in VS Code to ${id} was refused (${result.why}) — answered as cancelled`,
      );
      this._broker.settle(id, { cancelled: true }, NATIVE);
      return;
    }
    this._outputChannel.appendLine(
      `[UiProtocolBridge] the answer in VS Code to ${id} came after the question was closed — dropped`,
    );
  }

  /**
   * A quick pick — `select`'s own surface, and `confirm`'s while Remote
   * Control runs and the panel cannot show the card.
   *
   * One accommodation for senders whose text does not fit the widget's
   * single-line rows: an option's explanation (see OPTION_DETAIL_SEPARATOR in
   * src/shared/dialog-options.ts) moves to the row's own `detail` line rather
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
   *
   * Taking it back (design doc §7.3) sets a flag **before** hiding the pick:
   * the hide fires the same `onDidHide` as the user's Escape, and only the
   * flag tells the two apart. Escape is an answer — a dismissal — as it
   * always was; a pick that was taken back answers nothing.
   */
  private _askViaQuickPick(
    id: string,
    items: OptionPick[],
    title: string,
    placeholder: string | undefined,
    toAnswer: (value: string) => UiDialogAnswerValue,
  ): Promise<void> {
    return new Promise<void>((done) => {
      const pick = vscode.window.createQuickPick<OptionPick>();
      let withdrawn = false;
      const attached = this._broker.attach(id, 'native', {
        withdraw: () => {
          withdrawn = true;
          pick.hide();
        },
      });
      if (!attached) {
        pick.dispose();
        done();
        return;
      }
      pick.title = title;
      if (placeholder !== undefined) pick.placeholder = placeholder;
      pick.items = items;
      pick.ignoreFocusOut = true;
      // The explanation lives on `detail`, so let typing filter on it too.
      pick.matchOnDetail = true;

      let accepted: string | undefined;
      pick.onDidAccept(() => {
        accepted = pick.selectedItems[0]?.value;
        pick.hide();
      });
      // Fires on accept, on dismissal and on being taken back — the single
      // point where the pick is over, so it answers at most once.
      pick.onDidHide(() => {
        pick.dispose();
        if (!withdrawn) this._settleNative(id, accepted !== undefined ? toAnswer(accepted) : { cancelled: true });
        done();
      });
      pick.show();
    });
  }

  /**
   * `confirm` while Remote Control is off: a modal warning, as it always was.
   *
   * A modal cannot be taken back — the API takes no cancellation token — so
   * it is shown only when no phone can answer the question first. Should
   * Remote Control start while it is open, a phone may still answer; the
   * modal then stays until clicked, and its click is dropped as late.
   */
  private async _askViaModal(req: ConfirmRequest): Promise<void> {
    // pi sends `title` as the headline ("Clear session?") and `message` as the
    // supporting detail ("All messages will be lost."). In a VS Code modal the
    // first arg is the bold primary line and `detail` is the smaller text below.
    const { primary, detail } = confirmText(req);
    let result: string | undefined;
    try {
      result = await vscode.window.showWarningMessage(primary, { modal: true, detail }, CONFIRM_YES, CONFIRM_NO);
    } catch {
      // Defensive — showWarningMessage should not throw.
    }
    if (result === CONFIRM_YES) this._settleNative(req.id, { confirmed: true });
    else if (result === CONFIRM_NO) this._settleNative(req.id, { confirmed: false });
    // Dismissed without selecting — treat as cancelled (pi maps cancel → false for confirm).
    else this._settleNative(req.id, { cancelled: true });
  }

  /**
   * A plain `input` — and any `input` when the card cannot be shown — in an
   * input box. Its title is one line and collapses newlines, so a title built
   * from several blocks arrives as a single centred run of text: everything
   * after the first block moves to `prompt`, which renders below the box and
   * wraps without a height limit. The sender's own placeholder stays in the
   * box, where the user types.
   *
   * Taken back with a cancellation token (design doc §7.3). A cancelled box
   * resolves to `undefined`, exactly like the user's Escape, so the token is
   * what tells them apart: a box that was taken back answers nothing.
   */
  private async _askViaInputBox(req: InputRequest): Promise<void> {
    const cancel = new vscode.CancellationTokenSource();
    if (!this._broker.attach(req.id, 'native', { withdraw: () => cancel.cancel() })) {
      cancel.dispose();
      return;
    }
    const blocks = req.title === undefined ? undefined : splitTitleBlocks(req.title);
    try {
      let value: string | undefined;
      try {
        value = await vscode.window.showInputBox(
          {
            title: blocks?.head ?? req.title,
            prompt: blocks?.rest,
            placeHolder: req.placeholder,
            ignoreFocusOut: true,
          },
          cancel.token,
        );
      } catch {
        // Defensive.
      }
      if (cancel.token.isCancellationRequested) return;
      this._settleNative(req.id, value !== undefined ? { value } : { cancelled: true });
    } finally {
      cancel.dispose();
    }
  }

  /**
   * `editor` requests a multi-line editor.  VS Code has no built-in multi-line
   * input box, so we open a temporary document, let the user edit, and read the
   * text when they confirm via a quick-pick prompt.
   *
   * The scratch document is backed by a **temp file on disk** (not an untitled
   * doc): an untitled doc is dirty as soon as it has content, and closing a
   * dirty untitled editor pops a "Save changes?" prompt.  A file-backed doc can
   * be reverted to a clean state and then closed silently (see _closeEditorDoc).
   *
   * Taken back (design doc §7.3) — answered on a phone, expired, the agent
   * gone — the Submit / Cancel prompt is cancelled through its token, and the
   * document is reverted and closed as on any other exit: what was typed in
   * it is not the answer any more, and must not ask to be saved.
   */
  private async _askViaEditor(req: EditorRequest): Promise<void> {
    const cancel = new vscode.CancellationTokenSource();
    if (!this._broker.attach(req.id, 'native', { withdraw: () => cancel.cancel() })) {
      cancel.dispose();
      return;
    }
    // Sanitise the request id for use in a filename (pi ids are uuids, but be
    // defensive against any stray path characters).
    const safeId = req.id.replace(/[^a-zA-Z0-9_-]/g, '_');
    const tmpUri = vscode.Uri.file(path.join(os.tmpdir(), `wingman-editor-${safeId}.txt`));

    let doc: vscode.TextDocument | undefined;
    // Only a document that was put in an editor has an editor to close: one
    // answered elsewhere while it was opening is never brought to the front.
    let shown = false;
    try {
      await vscode.workspace.fs.writeFile(tmpUri, Buffer.from(req.prefill ?? '', 'utf8'));
      doc = await vscode.workspace.openTextDocument(tmpUri);
      // Answered elsewhere while the document was being opened: not shown.
      if (cancel.token.isCancellationRequested) return;
      shown = true;
      await vscode.window.showTextDocument(doc, { preview: false });
      if (cancel.token.isCancellationRequested) return;

      // Prompt the user to confirm or cancel via a quick-pick overlay.
      const action = await vscode.window.showQuickPick(
        ['Submit', 'Cancel'],
        { title: req.title ?? 'Edit text — choose Submit when done', ignoreFocusOut: true },
        cancel.token,
      );
      if (cancel.token.isCancellationRequested) return;
      this._settleNative(req.id, action === 'Submit' ? { value: doc.getText() } : { cancelled: true });
    } finally {
      cancel.dispose();
      if (doc && shown) await this._closeEditorDoc(doc);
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
  private _scheduleRequestTimeout(req: BlockingRequest): void {
    if (!req.timeout || req.timeout <= 0) return;
    const handle = setTimeout(() => {
      if (this._disposed) return; // bridge gone — nothing to do
      this._requestTimers.set(req.id, null); // mark as expired
      this._outputChannel.appendLine(
        `[UiProtocolBridge] request ${req.id} (${req.method}) timed out after ${req.timeout}ms — late response will be suppressed`,
      );
      // pi has answered its own side. The question is taken back from every
      // place that shows it — the card leaves a note that it expired, a
      // dialog in VS Code closes — and the broker gives nobody's answer to
      // pi any more: a quick pick left open here used to send a second
      // response once the marker's cleanup below had run.
      this._broker.expire(req.id);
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
