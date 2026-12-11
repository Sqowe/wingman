/**
 * WingmanViewProvider — registers and manages the chat WebviewView.
 *
 * Phase 1 additions:
 *  - Accept an AgentController ref so events can be forwarded to the webview.
 *  - Handle `sendPrompt` messages from the webview.
 *  - Expose `postAgentEvent()` for the controller to call.
 */

import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as path from 'path';
import * as fs from 'fs';
import type { AgentController } from '../agent/controller';
import type { HostMessage, PiStatus, WebviewMessage, PiCommand, SessionStats, ModelState, AttachedImage, InstructionFilesInfo, AgentMemoryInfo, UiDialogMessage, UiDialogAnswerMessage, UiDialogAnswerValue, UiDialogCancelMessage, UiStatusMessage, UiWidgetMessage, UiTitleMessage, ImageDropReason, SendPromptMessage, PairingCodeMessage, PromptAcceptedMessage, PromptRejectedMessage } from '../shared/messages';
import { MAX_PROMPT_BYTES, MAX_EDITOR_ANSWER_CHARS, MAX_CLIPBOARD_BYTES, MAX_PATCH_BYTES, MAX_IMAGE_BYTES, MAX_IMAGES_PER_PROMPT, MAX_TOTAL_IMAGE_BYTES, ALLOWED_IMAGE_MIME_TYPES, type AllowedImageMimeType } from '../shared/limits';
import { isWithinOrEqualDir, isSameDir } from '../shared/path-guard';
import type { RpcEvent } from '../agent/transport';
import type { DiffService } from '../diff/diff-service';
import type { PhoneChannel, PushMoment } from '../remote/view-hub';
import type { DialogBroker, DialogSettlement, DialogWithdrawReason } from '../ui-protocol/dialog-broker';

/**
 * Where a prompt came from — the surface its answer goes back to.
 *
 * The panel and the phones are two windows onto one session; the answer to
 * a prompt (accepted, refused, the images that were dropped) belongs to the
 * one that sent it (§6.2).
 */
type PromptOrigin = { surface: 'webview' } | { surface: 'phone'; deviceId: string };

/** Maximum ms between accepted prompts (simple rate-limit). */
const PROMPT_RATE_LIMIT_MS = 500;

/**
 * Internal-only metadata carried alongside a validated `sendPrompt` message.
 * Not part of the wire protocol — it travels from the message validator to
 * the send handler, which turns it into the `promptAccepted` acknowledgement.
 */
interface SendPromptMeta {
  /** Number of attachments the webview sent that the host did not forward. */
  imagesDropped: number;
  /** Cause of the drop; null when nothing was dropped. */
  dropReason: ImageDropReason | null;
}

/**
 * A validated webview message. `sendPrompt` carries the extra `meta` field
 * with the image accounting; every other message is the wire type as-is.
 */
type ValidatedWebviewMessage =
  | Exclude<WebviewMessage, SendPromptMessage>
  | (SendPromptMessage & { meta?: SendPromptMeta });

/** Maximum clipboard writes accepted per window (simple rate-limit, defense-in-depth). */
const COPY_RATE_LIMIT_MS = 200;

/** Maximum openExternal calls per window (prevents browser-window spam). */
const OPEN_EXTERNAL_RATE_LIMIT_MS = 500;

/**
 * How many pairing cards the host keeps for the webview.
 *
 * The cards are re-posted when the webview reports ready, so that a pairing
 * begun while the panel was closed is not lost. The buffer is bounded: a
 * window that paired many phones over a long session must not hold every
 * matrix it ever drew.
 */
const PAIRING_CARD_BUFFER = 20;

export class WingmanViewProvider implements vscode.WebviewViewProvider {
  /** Must match the `id` in package.json contributes.views. */
  public static readonly viewType = 'sqoweWingman.chat';

  private _view?: vscode.WebviewView;
  private _webviewReady = false;
  private _lastPiStatus?: PiStatus;
  /** Last commands list — null = not yet fetched, [] = fetched but empty. */
  private _lastCommands: PiCommand[] | null = null;
  /** Last agent liveness reported by the controller — replayed on (re)ready. */
  private _lastAgentStatus?: { running: boolean; cwd?: string; reason?: string };
  /** Buffered UI protocol state — replayed when the webview becomes ready. */
  private _pendingUiStatuses = new Map<string, string | null>();
  private _pendingUiWidgets = new Map<string, { lines: string[] | null; placement: 'aboveEditor' | 'belowEditor' }>();
  private _pendingUiTitle: string | null = null;
  /**
   * The extension-UI state as it stands — kept apart from the panel's
   * replay buffers.
   *
   * The buffers are the **panel's** business: they are cleared once the
   * panel has them. A phone that joins later is shown the state itself, so
   * it has to live somewhere the panel's buffers do not reach (§6.3).
   */
  private readonly _uiStatuses = new Map<string, string | null>();
  private readonly _uiWidgets = new Map<string, { lines: string[] | null; placement: 'aboveEditor' | 'belowEditor' }>();
  private _uiTitle: string | null = null;
  private _pendingUiEditorText: string | null = null;
  private _viewDisposables: vscode.Disposable[] = [];
  private _controller?: AgentController;
  private _diffService?: DiffService;
  /** Bounded buffer of events received before the webview signals `ready`. */
  private _pendingEvents: Array<{ event: RpcEvent; bytes: number }> = [];
  /** Total byte size of buffered events. */
  private _pendingEventBytes = 0;
  private static readonly _MAX_PENDING_EVENTS = 20;
  private static readonly _MAX_PENDING_EVENT_BYTES = 512_000; // 512 KB total
  /** Last model state — replayed on webview (re)ready so the composer knows image support immediately. */
  private _lastModelState: ModelState | null | undefined;
  /** Last chat UI config — replayed on webview (re)ready so edit cards show the right buttons immediately. */
  private _lastChatConfig: boolean | undefined;
  /** Last instruction files info — replayed on webview (re)ready. undefined = never set. */
  private _lastInstructionFiles: InstructionFilesInfo | null | undefined;
  /** Last Claude Code memory info — replayed on webview (re)ready. undefined = never set. */
  private _lastClaudeMemory: AgentMemoryInfo | null | undefined;
  /** Last Codex memory info — replayed on webview (re)ready. undefined = never set. */
  private _lastCodexMemory: AgentMemoryInfo | null | undefined;
  /** Timestamp of the last accepted sendPrompt — for basic rate-limiting. */
  private _lastPromptAt = 0;
  /** Timestamp of the last accepted clipboard write — for basic rate-limiting. */
  private _lastCopyAt = 0;
  /** Timestamp of the last accepted openExternal call — prevents browser-window spam. */
  private _lastOpenExternalAt = 0;
  /** True while a prompt is in-flight — prevents concurrent sends. */
  private _promptInFlight = false;
  /**
   * The surface whose prompt went to pi and has not been echoed yet.
   *
   * pi reports every prompt it takes as a user message. The surface that
   * sent the prompt shows it the moment it sends it, so pi's echo is not
   * sent back to it — and it goes to every other surface, which shows it
   * from pi's own record (§15.14). The host lets one prompt through at a
   * time and none while a turn runs, so the first user message after a
   * prompt is that prompt's echo.
   */
  private _echoOwner: PromptOrigin | undefined;
  /** The owner of the echo whose `message_end` is still to come. */
  private _echoEndOwner: PromptOrigin | undefined;
  /**
   * The pairing cards, by attempt id — the latest state of each.
   *
   * A pairing may be begun while the chat panel is closed, or before React
   * has mounted; the cards are re-posted when the webview reports ready.
   */
  private readonly _pairingCards = new Map<string, PairingCodeMessage>();
  /**
   * The phones' side of the session.
   *
   * Absent while Remote Control is not running: with it off, nothing in
   * `src/remote/` runs at all, and the provider behaves exactly as it did
   * before the feature existed.
   */
  private _phone?: PhoneChannel;
  /**
   * The owner of every blocking question while it is open — handed over by
   * the bridge (design doc §7.2). The panel's card and the phones' cards are
   * two of its places; their answers go to it, and the first one wins.
   */
  private _broker?: DialogBroker;
  /** How to stop hearing the broker's questions. */
  private _brokerOpened?: () => void;
  /** How to stop hearing how many of the broker's questions are open. */
  private _brokerSize?: () => void;
  /** Who hears the moments a push notification is about (§9). */
  private readonly _pushListeners = new Set<(moment: PushMoment) => void>();
  /** Who hears that the number of questions waiting changed — the phones. */
  private readonly _questionListeners = new Set<() => void>();
  /**
   * The open questions this panel shows as a card, keyed by pi's request id.
   *
   * Re-posted when the panel says `ready`, so that a question is not lost to
   * a reload. A card stays here until its question is over — also while the
   * panel is closed, if Remote Control keeps the question open for the
   * phones: it is shown again when the panel comes back (§7.4).
   */
  private readonly _panelCards = new Map<string, UiDialogMessage>();

  constructor(private readonly _extensionUri: vscode.Uri) {}

  // ─── WebviewViewProvider ───────────────────────────────────────────────────

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this._view = webviewView;
    this._webviewReady = false;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview'),
        vscode.Uri.joinPath(this._extensionUri, 'media'),
      ],
    };

    webviewView.webview.html = this._buildHtml(webviewView.webview);

    this._viewDisposables.push(
      webviewView.webview.onDidReceiveMessage((raw: unknown) => {
        const message = this._validateMessage(raw);
        if (!message) return; // drop unknown / malformed messages

        // Gate all non-ready messages until the webview has signalled it's up.
        if (!this._webviewReady && message.type !== 'ready') return;

        switch (message.type) {
          case 'ready':
            this._webviewReady = true;
            if (this._lastPiStatus !== undefined) {
              this._postToWebview({ type: 'piStatus', status: this._lastPiStatus });
            }
            if (this._lastAgentStatus !== undefined) {
              this._postToWebview({
                type: 'agentStatus',
                running: this._lastAgentStatus.running,
                reason: this._lastAgentStatus.reason,
              });
            }
            // Replay commands list or trigger a fresh fetch.
            if (this._lastCommands !== null) {
              this._postToWebview({ type: 'commandsList', commands: this._lastCommands });
            } else {
              void this._controller?.getCommands();
            }
            // Flush buffered session messages
            if (this._pendingSessionMessages) {
              this._postToWebview({
                type: 'sessionMessages',
                messages: this._pendingSessionMessages,
              });
              this._pendingSessionMessages = null;
            }

            // Flush buffered events that arrived before the webview was ready.
            // The phones already have them — they were sent live — so the
            // replay is the panel's alone; a phone that was not there gets
            // them from the catch-up instead (§6.3).
            for (const { event } of this._pendingEvents) {
              this._view?.webview.postMessage({
                type: 'agentEvent',
                event: event as Record<string, unknown>,
              });
            }
            this._pendingEvents = [];
            this._pendingEventBytes = 0;
            // Flush buffered UI protocol state.
            for (const [key, text] of this._pendingUiStatuses) {
              this._postToWebview({ type: 'uiStatus', key, text });
            }
            this._pendingUiStatuses.clear();
            for (const [key, { lines, placement }] of this._pendingUiWidgets) {
              this._postToWebview({ type: 'uiWidget', key, lines, placement });
            }
            this._pendingUiWidgets.clear();
            if (this._pendingUiTitle !== null) {
              this._postToWebview({ type: 'uiTitle', title: this._pendingUiTitle });
              this._pendingUiTitle = null;
            }
            if (this._pendingUiEditorText !== null) {
              this._postToWebview({ type: 'uiSetEditorText', text: this._pendingUiEditorText });
              this._pendingUiEditorText = null;
            }
            // Replay model state so the composer knows image support immediately.
            if (this._lastModelState !== undefined) {
              this._postToWebview({ type: 'modelState', state: this._lastModelState });
            }
            // Replay chat UI config so edit cards show the right buttons immediately.
            if (this._lastChatConfig !== undefined) {
              this._postToWebview({ type: 'chatConfig', showViewDiffButton: this._lastChatConfig });
            }
            // Replay instruction files so the banner popover is accurate immediately.
            if (this._lastInstructionFiles !== undefined) {
              this._postToWebview({ type: 'instructionFiles', info: this._lastInstructionFiles });
            }
            // Replay Claude Code memory so the banner popover is accurate immediately.
            if (this._lastClaudeMemory !== undefined) {
              this._postToWebview({ type: 'claudeMemory', info: this._lastClaudeMemory });
            }
            // Replay Codex memory likewise.
            if (this._lastCodexMemory !== undefined) {
              this._postToWebview({ type: 'codexMemory', info: this._lastCodexMemory });
            }
            // Replay the terminal session-stats summary so the chat footer card
            // is correct immediately after a webview reload (mid-session).
            if (this._lastStatsSettled !== undefined) {
              this._postToWebview({ type: 'sessionStatsSettled', stats: this._lastStatsSettled });
            }
            // Re-post the pairing cards: the pairing may have been begun
            // before the panel was ready, and the code must not be lost.
            for (const card of this._pairingCards.values()) {
              this._postToWebview(card);
            }
            // Re-post any question card still awaiting an answer. The request id
            // is unchanged, so an answer after a webview reload still correlates
            // (design doc §6). pi is blocked on these, so they must not be lost.
            for (const card of this._panelCards.values()) {
              this._postToWebview(card);
            }
            break;

          case 'sendPrompt':
            void this._handleSendPrompt(message.text, message.images, message.meta);
            break;

          case 'copyToClipboard':
            void this._handleCopyToClipboard(message.text);
            break;

          case 'abortTurn':
            void this._controller?.sendAbort();
            break;

          case 'openExternal':
            void this._handleOpenExternal(message.url);
            break;

          case 'openDiff':
            void this._handleOpenDiff(message.patch, message.toolCallId);
            break;

          case 'requestCommands':
            void this._controller?.getCommands();
            break;

          case 'newSession':
            // The webview forwards the new-session shortcut (keybindings don't
            // reach the iframe). Run the same native command the palette uses.
            void vscode.commands.executeCommand('sqoweWingman.newSession');
            break;

          case 'openFile':
            void this._handleOpenFile(message.path);
            break;

          case 'openFolder':
            void this._handleOpenFolder(message.path);
            break;

          case 'uiDialogAnswer':
            this._handleUiDialogAnswer(message, 'webview');
            break;

          case 'diag':
            // Diagnostic trace from the webview (image-attachment path).
            // Written to the output channel so it lands in the persisted
            // window log and can be read after the fact.
            this._controller?.outputChannel?.appendLine(
              `[webview] ${message.scope}: ${message.detail}`,
            );
            break;
        }
      }),
    );

    webviewView.onDidDispose(() => {
      this._webviewReady = false;
      this._view = undefined;
      this._pendingEvents = [];
      this._pendingEventBytes = 0;
      if (this._phone) {
        // Remote Control runs: losing one surface does not answer the
        // question. The phones keep it, and the panel shows it again when it
        // comes back (design doc §7.4).
        if (this._panelCards.size > 0) {
          this._controller?.outputChannel?.appendLine(
            `[WingmanViewProvider] the panel closed; ${this._panelCards.size} open question card(s) stay open for the phones`,
          );
        }
      } else {
        // The surface that was going to answer these is gone. Dismiss them so
        // pi is answered rather than left blocked on a dead webview.
        this._dismissPanelCards('webview disposed');
      }
      for (const d of this._viewDisposables) d.dispose();
      this._viewDisposables = [];
    });
  }

  // ─── Public host → webview API ────────────────────────────────────────────

  public setController(controller: AgentController): void {
    this._controller = controller;
  }

  public setDiffService(diffService: DiffService): void {
    this._diffService = diffService;
  }

  /**
   * The phones' side of the session.
   *
   * Absent while Remote Control is not running: with it off, the provider
   * behaves exactly as it did before the feature existed.
   */
  public setPhoneChannel(channel: PhoneChannel | undefined): void {
    const stopping = this._phone !== undefined && channel === undefined;
    this._phone = channel;
    // Remote Control stopped while the panel was closed: the questions the
    // panel showed were kept open for the phones, and nothing shows them any
    // more. They are dismissed — what closing the panel does when Remote
    // Control is off (§7.4).
    if (stopping && !this._view) {
      this._dismissPanelCards('Remote Control stopped while the panel was closed');
    }
  }

  /**
   * The owner of every blocking question — handed over by the bridge.
   *
   * The panel's card and the phones' cards are its places, and their
   * answers go to it (design doc §7.2).
   */
  public setDialogBroker(broker: DialogBroker): void {
    this._brokerOpened?.();
    this._brokerSize?.();
    this._broker = broker;
    // The phones' loaders show how many questions wait in this window. The
    // new broker's number may differ from the old one's: the phones read it
    // again now — a number they already have is not sent twice.
    this._brokerSize = broker.onSizeChanged(() => this._fireQuestionsChanged());
    this._fireQuestionsChanged();
    // Every question pi asks is a moment for a push notification, whatever
    // shows it — a permission prompt in a quick pick above all (§9).
    this._brokerOpened = broker.onOpened((card) =>
      this._firePushMoment({
        kind: 'question',
        ...(card.expiresAt !== undefined ? { expiresAt: card.expiresAt } : {}),
      }),
    );
  }

  /**
   * Hear the moments a push notification is about: a question was opened,
   * or a run finished (design doc §9). Remote Control listens while it runs;
   * whether a notification goes out is its decision.
   */
  public onPushMoment(listener: (moment: PushMoment) => void): { dispose(): void } {
    this._pushListeners.add(listener);
    return {
      dispose: () => {
        this._pushListeners.delete(listener);
      },
    };
  }

  /**
   * How many questions pi is waiting on in this window — every open
   * question, whatever shows it. A phone's loader shows the number for this
   * computer while another app's UI is on screen
   * (docs/design/remote-kit-adoption.md §4).
   */
  public waitingQuestions(): number {
    return this._broker?.size ?? 0;
  }

  /** Hear that the number of questions waiting may have changed. */
  public onQuestionsChanged(listener: () => void): { dispose(): void } {
    this._questionListeners.add(listener);
    return {
      dispose: () => {
        this._questionListeners.delete(listener);
      },
    };
  }

  private _fireQuestionsChanged(): void {
    for (const listener of [...this._questionListeners]) {
      try {
        listener();
      } catch (err) {
        this._controller?.outputChannel?.appendLine(
          `[WingmanViewProvider] a listener of the waiting questions failed: ${String(err)}`,
        );
      }
    }
  }

  private _firePushMoment(moment: PushMoment): void {
    for (const listener of [...this._pushListeners]) {
      try {
        listener(moment);
      } catch (err) {
        this._controller?.outputChannel?.appendLine(
          `[WingmanViewProvider] a push listener failed: ${String(err)}`,
        );
      }
    }
  }

  /**
   * Whether Remote Control runs in this window — whether a phone may answer
   * a question. The bridge asks it of a `confirm`: while a phone may answer,
   * the question cannot be a modal, which nothing can take back (§7.2).
   */
  public isRemoteRunning(): boolean {
    return this._phone !== undefined;
  }

  // ─── The phones' side ───────────────────────────────────────────────────────

  /**
   * A message arrived from a phone.
   *
   * The phone's messages go through the **same** validation as the webview's:
   * a phone is a second window onto the session, not a second trust level
   * (§10). The allow-list that says what a phone may say at all is applied
   * before this, by the hub.
   *
   * `deviceId` is the phone the message came from — it is what tells the
   * other surfaces that the question was answered elsewhere (§7.3).
   */
  public handleRemoteClientMessage(deviceId: string, raw: unknown): void {
    const message = this._validateMessage(raw);
    if (!message) return;
    switch (message.type) {
      case 'ready':
        // The phone's UI has mounted. The catch-up is what fills a phone in
        // (§6.3), and it follows on its own — the phone asks for it when it
        // opens the room.
        return;

      case 'sendPrompt':
        // Text only: the images of a prompt from a phone were dropped by the
        // hub (§14), and the reply goes to the phone that sent it.
        void this._handleSendPrompt(message.text, undefined, undefined, {
          surface: 'phone',
          deviceId,
        });
        return;

      case 'abortTurn':
        void this._controller?.sendAbort();
        return;

      case 'uiDialogAnswer':
        this._handleUiDialogAnswer(message, 'phone', deviceId);
        return;

      default:
        // The allow-list has already said what a phone may send, so this is
        // a fault in the allow-list rather than in the phone.
        this._controller?.outputChannel?.appendLine(
          `[WingmanViewProvider] a message from the phone ${deviceId} was not handled: ${message.type}`,
        );
        return;
    }
  }

  /**
   * The session's status — the messages the webview gets when it says
   * `ready`.
   *
   * A phone that opens a room is given the same status (§6.3): without it
   * the phone's header would show nothing about the session it is looking
   * at. The extension-UI state is in there too — a phone is allowed to show
   * it, so a phone that joins late must be given it.
   */
  public catchupStatus(): HostMessage[] {
    const status: HostMessage[] = [];
    if (this._lastPiStatus !== undefined) {
      status.push({ type: 'piStatus', status: this._lastPiStatus });
    }
    if (this._lastAgentStatus !== undefined) {
      status.push({
        type: 'agentStatus',
        running: this._lastAgentStatus.running,
        reason: this._lastAgentStatus.reason,
      });
    }
    if (this._lastChatConfig !== undefined) {
      status.push({ type: 'chatConfig', showViewDiffButton: this._lastChatConfig });
    }
    if (this._lastModelState !== undefined) {
      status.push({ type: 'modelState', state: this._lastModelState });
    }
    for (const [key, text] of this._uiStatuses) {
      status.push({ type: 'uiStatus', key, text });
    }
    for (const [key, { lines, placement }] of this._uiWidgets) {
      status.push({ type: 'uiWidget', key, lines, placement });
    }
    if (this._uiTitle !== null) {
      status.push({ type: 'uiTitle', title: this._uiTitle });
    }
    return status;
  }

  /**
   * The transcript — the completed messages of the session.
   *
   * Null when they cannot be read: a transcript that is empty because the
   * read failed is a lie, and the phone would show an empty conversation.
   */
  public async catchupMessages(): Promise<unknown[] | null> {
    if (!this._controller) return null;
    return this._controller.fetchSessionMessages();
  }

  /**
   * The questions that are still open, as cards.
   *
   * A phone that opens a room while the agent is waiting for an answer must
   * see the question — it is the whole point of the feature (§1).
   */
  public catchupDialogs(): HostMessage[] {
    // Every open question, whatever VS Code shows it in — a permission
    // prompt in a quick pick too (§7.2).
    return this._broker?.openCards() ?? [];
  }

  // ─── Runtime message validation ───────────────────────────────────────────

  /**
   * Validate that an incoming postMessage payload is a known WebviewMessage.
   * Returns the typed message or null if validation fails.
   * Unknown/malformed messages are logged at debug level to aid schema-drift diagnosis.
   */
  private _validateMessage(raw: unknown): ValidatedWebviewMessage | null {
    if (typeof raw !== 'object' || raw === null) {
      this._controller?.outputChannel?.appendLine(
        `[WingmanViewProvider] dropped non-object message: ${typeof raw}`,
      );
      return null;
    }
    const msg = raw as Record<string, unknown>;
    if (typeof msg['type'] !== 'string') {
      this._controller?.outputChannel?.appendLine(
        '[WingmanViewProvider] dropped message with non-string type',
      );
      return null;
    }

    switch (msg['type']) {
      case 'ready':
        return { type: 'ready' };

      case 'diag': {
        // Diagnostic trace from the webview (image-attachment path). The
        // detail is free-form, so it is sanitised: a scope outside the known
        // namespace is ignored, and the detail is length-capped and stripped
        // of newlines and control characters — it ends up verbatim in a log
        // file, so it must not be able to forge log lines or flood them.
        if (typeof msg['scope'] !== 'string' || typeof msg['detail'] !== 'string') return null;
        if (!/^composer\.[A-Za-z]+$/.test(msg['scope'])) return null;
        const scope = msg['scope'];
        const detail = msg['detail']
          .replace(/[\r\n\t]+/g, ' ')
          // eslint-disable-next-line no-control-regex
          .replace(/[\x00-\x1F\x7F]/g, ' ')
          .slice(0, 500);
        return { type: 'diag', scope, detail };
      }

      case 'sendPrompt':
        if (typeof msg['text'] !== 'string') {
          this._controller?.outputChannel?.appendLine(
            '[WingmanViewProvider] dropped sendPrompt: missing/invalid text field',
          );
          return null;
        }
        {
          // Short-circuit: skip expensive validation when model is text-only or unknown.
          const rawImages = msg['images'];
          const supportsImages = this._lastModelState?.supportsImages === true;
          const rawCount = Array.isArray(rawImages) ? rawImages.length : 0;
          const rawBytes = Array.isArray(rawImages)
            ? rawImages.reduce((sum, im) => {
                const d = (im as Record<string, unknown> | null)?.['data'];
                return sum + (typeof d === 'string' ? d.length : 0);
              }, 0)
            : 0;
          this._controller?.outputChannel?.appendLine(
            `[WingmanViewProvider] sendPrompt: raw images=${rawCount} base64chars=${rawBytes} ` +
            `supportsImages=${supportsImages} model=${this._lastModelState?.modelName ?? 'unknown'}`,
          );
          let images: AttachedImage[] = [];
          let imagesDropped = 0;
          let dropReason: ImageDropReason | null = null;
          if (rawCount > 0) {
            const modelState = this._lastModelState;
            if (modelState === undefined || modelState === null) {
              // The host does not know the model's capabilities yet — that is
              // not the same as "the model cannot take images", and the
              // webview must not be told a lie.
              imagesDropped = rawCount;
              dropReason = 'model-unknown';
              this._controller?.outputChannel?.appendLine(
                `[WingmanViewProvider] sendPrompt: DROPPED ${rawCount} image(s) — the model's ` +
                `capabilities are not known yet`,
              );
            } else if (modelState.supportsImages !== true) {
              // The active model is known and cannot take images at all.
              imagesDropped = rawCount;
              dropReason = 'modality';
              this._controller?.outputChannel?.appendLine(
                `[WingmanViewProvider] sendPrompt: DROPPED ${rawCount} image(s) — the active model ` +
                `does not accept image input`,
              );
            } else {
              images = this._validateImages(rawImages);
              imagesDropped = rawCount - images.length;
              if (imagesDropped > 0) {
                dropReason = 'validation';
                this._controller?.outputChannel?.appendLine(
                  `[WingmanViewProvider] sendPrompt: DROPPED ${imagesDropped} image(s) — ` +
                  `the payload failed validation`,
                );
              }
            }
          }
          this._controller?.outputChannel?.appendLine(
            `[WingmanViewProvider] sendPrompt: validated ${images.length}/${rawCount} image(s)` +
            (dropReason ? ` (dropped ${imagesDropped}: ${dropReason})` : ''),
          );
          return {
            type: 'sendPrompt',
            text: msg['text'],
            ...(images.length ? { images } : {}),
            meta: { imagesDropped, dropReason },
          };
        }

      case 'copyToClipboard': {
        if (typeof msg['text'] !== 'string') {
          this._controller?.outputChannel?.appendLine(
            '[WingmanViewProvider] dropped copyToClipboard: missing/invalid text field',
          );
          return null;
        }
        // Hard byte-length cap — reject oversized payloads early.
        if (Buffer.byteLength(msg['text'], 'utf8') > MAX_CLIPBOARD_BYTES) {
          this._controller?.outputChannel?.appendLine(
            `[WingmanViewProvider] dropped copyToClipboard: payload exceeds ${MAX_CLIPBOARD_BYTES} bytes`,
          );
          return null;
        }
        return { type: 'copyToClipboard', text: msg['text'] };
      }

      case 'abortTurn':
        return { type: 'abortTurn' };

      case 'openExternal': {
        if (typeof msg['url'] !== 'string') {
          this._controller?.outputChannel?.appendLine(
            '[WingmanViewProvider] dropped openExternal: missing/invalid url field',
          );
          return null;
        }
        // Cap URL length to avoid extreme payloads.
        if (msg['url'].length > 2048) {
          this._controller?.outputChannel?.appendLine(
            '[WingmanViewProvider] dropped openExternal: url exceeds 2048 chars',
          );
          return null;
        }
        // Allow only safe schemes.
        let parsed: URL;
        try { parsed = new URL(msg['url']); } catch {
          this._controller?.outputChannel?.appendLine(
            `[WingmanViewProvider] dropped openExternal: invalid URL (type=${msg['type']})`,
          );
          return null;
        }
        if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) {
          this._controller?.outputChannel?.appendLine(
            `[WingmanViewProvider] dropped openExternal: disallowed scheme ${parsed.protocol}`,
          );
          return null;
        }
        return { type: 'openExternal', url: parsed.href };
      }

      case 'openDiff': {
        const kind = 'openDiff';
        if (typeof msg['patch'] !== 'string') {
          this._controller?.outputChannel?.appendLine(
            `[WingmanViewProvider] dropped ${kind}: missing/invalid patch field`,
          );
          return null;
        }
        if (typeof msg['toolCallId'] !== 'string') {
          this._controller?.outputChannel?.appendLine(
            `[WingmanViewProvider] dropped ${kind}: missing/invalid toolCallId field`,
          );
          return null;
        }
        if (Buffer.byteLength(msg['patch'], 'utf8') > MAX_PATCH_BYTES) {
          this._controller?.outputChannel?.appendLine(
            `[WingmanViewProvider] dropped ${kind}: patch exceeds ${MAX_PATCH_BYTES} bytes`,
          );
          return null;
        }
        return { type: kind, patch: msg['patch'], toolCallId: msg['toolCallId'] };
      }

      case 'requestCommands':
        return { type: 'requestCommands' };

      case 'newSession':
        return { type: 'newSession' };

      case 'openFile': {
        if (typeof msg['path'] !== 'string') {
          this._controller?.outputChannel?.appendLine(
            '[WingmanViewProvider] dropped openFile: missing/invalid path field',
          );
          return null;
        }
        if (msg['path'].length > 4096) {
          this._controller?.outputChannel?.appendLine(
            '[WingmanViewProvider] dropped openFile: path exceeds 4096 chars',
          );
          return null;
        }
        return { type: 'openFile', path: msg['path'] };
      }

      case 'openFolder': {
        if (typeof msg['path'] !== 'string') {
          this._controller?.outputChannel?.appendLine(
            '[WingmanViewProvider] dropped openFolder: missing/invalid path field',
          );
          return null;
        }
        if (msg['path'].length > 4096) {
          this._controller?.outputChannel?.appendLine(
            '[WingmanViewProvider] dropped openFolder: path exceeds 4096 chars',
          );
          return null;
        }
        return { type: 'openFolder', path: msg['path'] };
      }

      case 'uiDialogAnswer': {
        if (typeof msg['id'] !== 'string' || msg['id'].length === 0) {
          this._controller?.outputChannel?.appendLine(
            '[WingmanViewProvider] dropped uiDialogAnswer: missing/invalid id field',
          );
          return null;
        }
        // Exactly one of a dismissal, a Yes / No and a text. Each is checked
        // for the others' fields first, so a message with two cannot smuggle
        // one past the union's mutual exclusivity.
        if (msg['cancelled'] === true) {
          if (msg['value'] !== undefined || msg['confirmed'] !== undefined) {
            this._controller?.outputChannel?.appendLine(
              '[WingmanViewProvider] dropped uiDialogAnswer: cancelled answer must not carry a value',
            );
            return null;
          }
          return { type: 'uiDialogAnswer', id: msg['id'], cancelled: true };
        }
        if (msg['confirmed'] !== undefined) {
          if (typeof msg['confirmed'] !== 'boolean' || msg['value'] !== undefined) {
            this._controller?.outputChannel?.appendLine(
              '[WingmanViewProvider] dropped uiDialogAnswer: confirmed must be true or false, and alone',
            );
            return null;
          }
          return { type: 'uiDialogAnswer', id: msg['id'], confirmed: msg['confirmed'] };
        }
        if (typeof msg['value'] !== 'string') {
          this._controller?.outputChannel?.appendLine(
            '[WingmanViewProvider] dropped uiDialogAnswer: missing/invalid value field',
          );
          return null;
        }
        // The largest answer any card may send — an editor's text. Every
        // other kind is held to its own bound by the broker, which knows
        // which question the answer is for.
        if (msg['value'].length > MAX_EDITOR_ANSWER_CHARS) {
          this._controller?.outputChannel?.appendLine(
            `[WingmanViewProvider] dropped uiDialogAnswer: value exceeds ${MAX_EDITOR_ANSWER_CHARS} chars`,
          );
          return null;
        }
        return { type: 'uiDialogAnswer', id: msg['id'], value: msg['value'] };
      }

      default:
        this._controller?.outputChannel?.appendLine(
          `[WingmanViewProvider] dropped unknown message type: ${msg['type']}`,
        );
        return null;
    }
  }

  /**
   * Validate and sanitise a raw `images` field from a webview sendPrompt message.
   * Returns a clean `AttachedImage[]` (possibly empty if none pass validation).
   * Defense-in-depth: the webview enforces the same rules, but the host is
   * authoritative so a buggy or compromised webview cannot push bad payloads.
   */
  private _validateImages(raw: unknown): AttachedImage[] {
    if (!Array.isArray(raw)) return [];

    /** Max raw entries to inspect — prevents DoS from huge malformed arrays. */
    const MAX_RAW_ENTRIES = MAX_IMAGES_PER_PROMPT * 5;
    /** Max base64 string length for a single image at the per-image byte cap. */
    const MAX_B64_LEN = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4; // +4 for padding

    const valid: AttachedImage[] = [];
    let totalBytes = 0;

    for (let i = 0; i < Math.min(raw.length, MAX_RAW_ENTRIES); i++) {
      const item = raw[i];
      if (typeof item !== 'object' || item === null) continue;
      const entry = item as Record<string, unknown>;

      const mimeType = entry['mimeType'];
      if (typeof mimeType !== 'string' || !(ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType)) {
        this._controller?.outputChannel?.appendLine(
          `[WingmanViewProvider] dropped image: disallowed mimeType ${String(mimeType)}`,
        );
        continue;
      }

      let dataRaw: string = entry['data'] as string;
      if (typeof entry['data'] !== 'string' || entry['data'].length === 0) {
        this._controller?.outputChannel?.appendLine(
          '[WingmanViewProvider] dropped image: missing/empty data field',
        );
        continue;
      }

      // Strip data-URL prefix if the webview accidentally forwarded one.
      // Verify the embedded MIME matches the declared mimeType to prevent
      // type spoofing.
      if (dataRaw.startsWith('data:')) {
        const commaIdx = dataRaw.indexOf(',');
        if (commaIdx < 0) {
          this._controller?.outputChannel?.appendLine(
            '[WingmanViewProvider] dropped image: malformed data URL (no comma)',
          );
          continue;
        }
        // Parse the declared MIME from the data URL header (data:<mime>;base64).
        const header = dataRaw.slice(5, commaIdx); // strip 'data:'
        const declaredMime = header.split(';')[0];
        if (declaredMime !== mimeType) {
          this._controller?.outputChannel?.appendLine(
            `[WingmanViewProvider] dropped image: data URL MIME '${declaredMime}' doesn't match declared '${String(mimeType)}'`,
          );
          continue;
        }
        dataRaw = dataRaw.slice(commaIdx + 1);
      }
      const data: string = dataRaw;

      // Early-reject strings that are clearly too long for the per-image cap.
      if (data.length > MAX_B64_LEN) {
        this._controller?.outputChannel?.appendLine(
          `[WingmanViewProvider] dropped image: base64 string exceeds max length`,
        );
        continue;
      }

      // Validate base64: only allowed chars and valid padding.
      // Reject length % 4 === 1 (structurally invalid — no valid base64 ends
      // with 1 unpadded character after a complete group).
      if (data.length % 4 === 1) {
        this._controller?.outputChannel?.appendLine(
          '[WingmanViewProvider] dropped image: invalid base64 length (len % 4 === 1)',
        );
        continue;
      }
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
        this._controller?.outputChannel?.appendLine(
          '[WingmanViewProvider] dropped image: data contains invalid base64 characters',
        );
        continue;
      }

      // Estimate decoded size via base64 length heuristic.
      const decodedBytes = Math.floor((data.length * 3) / 4);
      if (decodedBytes > MAX_IMAGE_BYTES) {
        this._controller?.outputChannel?.appendLine(
          `[WingmanViewProvider] dropped image: decoded size ~${decodedBytes} exceeds ${MAX_IMAGE_BYTES} bytes`,
        );
        continue;
      }

      // Enforce total payload cap.
      if (totalBytes + decodedBytes > MAX_TOTAL_IMAGE_BYTES) {
        this._controller?.outputChannel?.appendLine(
          `[WingmanViewProvider] stopped: total payload would exceed ${MAX_TOTAL_IMAGE_BYTES} bytes`,
        );
        break;
      }

      totalBytes += decodedBytes;
      const size = typeof entry['size'] === 'number' ? (entry['size'] as number) : decodedBytes;
      const fileName = typeof entry['fileName'] === 'string' ? (entry['fileName'] as string) : undefined;
      const allowedMime = mimeType as AllowedImageMimeType;
      valid.push({ data, mimeType: allowedMime, size, ...(fileName !== undefined ? { fileName } : {}) });

      if (valid.length >= MAX_IMAGES_PER_PROMPT) {
        const remaining = raw.length - i - 1;
        if (remaining > 0) {
          this._controller?.outputChannel?.appendLine(
            `[WingmanViewProvider] clamped images to ${MAX_IMAGES_PER_PROMPT}; dropped ${remaining} overflow`,
          );
        }
        break;
      }
    }
    return valid;
  }

  public setPiStatus(status: PiStatus): void {
    this._lastPiStatus = status;
    this._postStatus({ type: 'piStatus', status });
  }

  /**
   * Called by AgentController to report agent-transport liveness. A
   * `running: false` after a successful start means pi exited/crashed.
   */
  public postAgentStatus(status: { running: boolean; cwd?: string; reason?: string }): void {
    this._lastAgentStatus = status;
    this._postStatus({
      type: 'agentStatus',
      running: status.running,
      cwd: status.cwd,
      reason: status.reason,
    });
  }

  /** Push an updated commands list to the webview (and cache for replay). */
  public postCommandsList(commands: PiCommand[]): void {
    this._lastCommands = commands.slice(); // defensive copy — null → [] marks as fetched
    if (this._webviewReady) {
      this._postMessage({ type: 'commandsList', commands });
    }
  }

  /**
   * Tell the webview to clear its rendered transcript because the active
   * session was replaced with a fresh, empty one. A reset is point-in-time —
   * if the webview is not yet ready there is nothing to clear (it starts empty),
   * so nothing is cached.
   */
  public postSessionReset(): void {
    // The phones' side goes with it: the events of the old session must not
    // be given to a phone that opens the new one (§6.3).
    this._phone?.resetSession();
    // The extension-UI state belongs to the old session too.
    this._uiStatuses.clear();
    this._uiWidgets.clear();
    this._uiTitle = null;
    // Clear buffered UI protocol state so stale title/status/widgets/editorText
    // from the old session are not replayed into the new one when the webview
    // becomes ready.
    this._pendingUiStatuses.clear();
    this._pendingUiWidgets.clear();
    this._pendingUiTitle = null;
    this._pendingUiEditorText = null;
    // A question belongs to the conversation being replaced. Every one is
    // ended — pi is told it was cancelled — and taken back from wherever it
    // is shown, a dialog in VS Code included, rather than left live in the
    // new session (design doc §7.4).
    const ended = this._broker?.endAll('sessionReset') ?? 0;
    if (ended > 0) {
      this._controller?.outputChannel?.appendLine(
        `[WingmanViewProvider] cancelling ${ended} open question(s): session reset`,
      );
    }
    // The panel's copy only: the phones were told by the hub's own reset
    // above, and a second one would have them ask for the room twice.
    if (this._webviewReady) {
      this._postToWebview({ type: 'sessionReset' });
    }
  }

  /**
   * Send session messages to the webview to replace the transcript.
   * Called after switching sessions.
   * If the webview is not ready, buffers the messages for replay.
   */
  public postSessionMessages(messages: unknown[]): void {
    if (this._webviewReady) {
      this._postMessage({ type: 'sessionMessages', messages });
    } else {
      // Buffer for replay when webview becomes ready
      this._pendingSessionMessages = messages;
    }
  }

  /**
   * Buffered session messages - replayed when webview becomes ready.
   */
  private _pendingSessionMessages: unknown[] | null = null;

  // ─── UI protocol display methods (fire-and-forget) ────────────────────────

  /**
   * Show a pairing code in the transcript.
   *
   * The QR matrix is computed by the host (`qr` of
   * `@sqowe/remote-protocol/host`) and drawn by the webview: a `data:` image
   * would mean a CSP change, and injected HTML is not allowed in the webview
   * at all.
   *
   * The card is **kept**, and re-posted when the webview says it is ready:
   * the pairing may be begun while the chat panel is closed, or before React
   * has mounted, and the code must not be lost because of it. The latest
   * state of each attempt is kept — the card replaces itself in the
   * transcript when the attempt moves on.
   */
  public postPairingCode(card: PairingCodeMessage): void {
    this._pairingCards.set(card.id, card);
    // The buffer is bounded: a window that paired many phones over a long
    // session must not hold every matrix it ever drew. A **finished** card
    // goes first — a code that can still be scanned, or is in use, is what
    // the buffer is for — and only when every card is live does the oldest
    // live one go.
    while (this._pairingCards.size > PAIRING_CARD_BUFFER) {
      let evict: string | undefined;
      for (const [id, buffered] of this._pairingCards) {
        if (buffered.status !== 'waiting' && buffered.status !== 'requested') {
          evict = id;
          break;
        }
      }
      evict ??= this._pairingCards.keys().next().value;
      if (evict === undefined) break;
      this._pairingCards.delete(evict);
    }
    this._postMessage(card);
  }

  /** Called by UiProtocolBridge for setStatus — forwards to webview. */
  public postUiStatus(key: string, text: string | null): void {
    const message: UiStatusMessage = { type: 'uiStatus', key, text };
    this._uiStatuses.set(key, text);
    // The phones' copy does not wait for the panel to open: a phone is not
    // waiting for a panel (§6.3).
    this._phone?.post(message);
    if (this._webviewReady) {
      this._postToWebview(message);
    } else {
      // Buffer: last value per key wins (mirrors setStatus semantics).
      this._pendingUiStatuses.set(key, text);
    }
  }

  /** Called by UiProtocolBridge for setWidget — forwards to webview. */
  public postUiWidget(
    key: string,
    lines: string[] | null,
    placement: 'aboveEditor' | 'belowEditor',
  ): void {
    const message: UiWidgetMessage = { type: 'uiWidget', key, lines, placement };
    this._uiWidgets.set(key, { lines, placement });
    this._phone?.post(message);
    if (this._webviewReady) {
      this._postToWebview(message);
    } else {
      this._pendingUiWidgets.set(key, { lines, placement });
    }
  }

  /** Called by UiProtocolBridge for setTitle — forwards to webview. */
  public postUiTitle(title: string): void {
    const message: UiTitleMessage = { type: 'uiTitle', title };
    this._uiTitle = title;
    this._phone?.post(message);
    if (this._webviewReady) {
      this._postToWebview(message);
    } else {
      this._pendingUiTitle = title;
    }
  }

  /** Called by UiProtocolBridge for set_editor_text — forwards to webview. */
  public postUiSetEditorText(text: string): void {
    if (this._webviewReady) {
      this._postMessage({ type: 'uiSetEditorText', text });
    } else {
      this._pendingUiEditorText = text;
    }
  }

  // ─── Question cards (blocking, answer-bearing) ────────────────────────────

  /**
   * Show a blocking question as a card in the chat panel.
   *
   * Returns false when the card cannot be shown — no webview, or one that has
   * not signalled `ready`. The bridge then shows VS Code's own dialog rather
   * than blocking pi (docs/design/in-chat-question-cards.md §3, "When the card
   * cannot be shown"). This is the safety net for the whole feature: any
   * unexpected state resolves to the path that already works.
   *
   * Unlike the fire-and-forget `postUi*` methods, a card is never buffered for
   * a panel that is not there yet. Those carry display state where the last
   * value wins; this one carries a question pi is *blocked* on, so a delayed
   * card would strand the agent behind a view the user may never open.
   * Buffering only makes sense once the question is already live — hence the
   * `ready` re-post, not a queue.
   *
   * The phones' copy is not this method's business: every question is offered
   * to them by `offerDialogToPhones`, whatever VS Code shows.
   */
  public showDialogCard(card: UiDialogMessage): boolean {
    if (!this._view || !this._webviewReady || !this._broker) {
      this._controller?.outputChannel?.appendLine(
        `[WingmanViewProvider] showDialogCard(${card.id}): webview not ready — host will fall back`,
      );
      return false;
    }
    const attached = this._broker.attach(card.id, 'panel', {
      withdraw: (reason, settled) => this._withdrawPanelCard(card.id, reason, settled),
    });
    if (!attached) return false;
    this._panelCards.set(card.id, card);
    this._postToWebview(card);
    return true;
  }

  /**
   * Offer a blocking question to the phones — every question, whatever VS
   * Code shows it in (design doc §7.2).
   *
   * The card goes to the phones that are connected now; a phone that
   * connects later is given it by its catch-up (`catchupDialogs`). The
   * phones' place is registered whether Remote Control runs or not: it is
   * what takes the card back from a phone that was given it after Remote
   * Control started.
   */
  public offerDialogToPhones(card: UiDialogMessage): void {
    if (!this._broker) return;
    const attached = this._broker.attach(card.id, 'phones', {
      withdraw: (reason, settled) => this._withdrawPhoneCards(card.id, reason, settled),
    });
    if (attached) this._phone?.post(card);
  }

  /**
   * Take a question back from the panel.
   *
   * Nothing is said to a panel that answered the question itself — its card
   * already shows the answer — nor for a replaced session: the panel is told
   * that the whole session was replaced.
   */
  private _withdrawPanelCard(id: string, reason: DialogWithdrawReason, settled?: DialogSettlement): void {
    this._panelCards.delete(id);
    if (reason === 'sessionReset' || settled?.by.place === 'panel') return;
    if (!this._webviewReady) return;
    this._postToWebview(cancelNote(id, reason, settled));
  }

  /**
   * Take a question back from the phones.
   *
   * The phone that answered it is left alone — its card already shows the
   * answer; every other phone is told. A replaced session needs no word of
   * its own: the phones are told that the whole session was replaced.
   */
  private _withdrawPhoneCards(id: string, reason: DialogWithdrawReason, settled?: DialogSettlement): void {
    if (reason === 'sessionReset') return;
    const answeredBy = settled?.by.place === 'phone' ? settled.by.deviceId : undefined;
    this._phone?.withdrawDialog(id, answeredBy, reason, settled?.answer);
  }

  /**
   * Dismiss the questions the panel shows — the surface that would answer
   * them is gone, and nothing else shows them. A dismissal is an answer
   * (§7.4): pi is told the question was cancelled.
   */
  private _dismissPanelCards(why: string): void {
    if (!this._broker || this._panelCards.size === 0) return;
    this._controller?.outputChannel?.appendLine(
      `[WingmanViewProvider] cancelling ${this._panelCards.size} open question card(s): ${why}`,
    );
    // A snapshot: each settlement takes its card out of the map.
    for (const id of [...this._panelCards.keys()]) {
      this._broker.settle(id, { cancelled: true }, { place: 'panel' });
    }
    this._panelCards.clear();
  }

  /**
   * An answer from the panel or from a phone.
   *
   * **The first answer wins** (§7.2): the broker settles the question, and
   * every other surface is taken back. An answer that came second is told so
   * — on the surface that sent it, which took its card for answered — with
   * the answer that counts. An answer for a question nobody is waiting on any
   * more (withdrawn, timed out, reset) is dropped: forwarding it would risk a
   * second response to pi.
   */
  private _handleUiDialogAnswer(
    answer: UiDialogAnswerMessage,
    source: 'webview' | 'phone',
    deviceId?: string,
  ): void {
    if (!this._broker) {
      this._controller?.outputChannel?.appendLine(
        `[WingmanViewProvider] uiDialogAnswer(${answer.id}): no question is open — dropped`,
      );
      return;
    }
    const by = source === 'phone' && deviceId !== undefined
      ? { place: 'phone' as const, deviceId }
      : { place: 'panel' as const };
    const result = this._broker.settle(answer.id, answerValueOf(answer), by);
    switch (result.status) {
      case 'settled':
        return;
      case 'late': {
        // The same surface answering twice is not a race it lost: its card
        // already shows the answer that counts.
        const winner = result.winner.by;
        const sameSurface = winner.place === by.place
          && (winner.place !== 'phone' || (by.place === 'phone' && winner.deviceId === by.deviceId));
        this._controller?.outputChannel?.appendLine(
          `[WingmanViewProvider] uiDialogAnswer(${answer.id}): the question was already answered — dropped`,
        );
        if (sameSurface) return;
        const note = cancelNote(answer.id, 'alreadyAnswered', result.winner);
        if (by.place === 'phone') this._phone?.postTo(by.deviceId, note);
        else if (this._webviewReady) this._postToWebview(note);
        return;
      }
      case 'unknown':
        this._controller?.outputChannel?.appendLine(
          `[WingmanViewProvider] uiDialogAnswer(${answer.id}): no open question — dropped`,
        );
        return;
      case 'refused':
        this._controller?.outputChannel?.appendLine(
          `[WingmanViewProvider] uiDialogAnswer(${answer.id}) refused: ${result.why}`,
        );
        return;
    }
  }

  /** Push the active model's capabilities to the webview (and cache for replay on ready). */
  public postModelState(state: ModelState | null): void {
    this._lastModelState = state;
    this._postStatus({ type: 'modelState', state });
  }

  /** Push resolved instruction files to the webview (and cache for replay on ready). */
  public postInstructionFiles(info: InstructionFilesInfo | null): void {
    this._lastInstructionFiles = info;
    if (this._webviewReady) {
      this._postMessage({ type: 'instructionFiles', info });
    }
  }

  /** Push Claude Code memory info to the webview (and cache for replay on ready). */
  public postClaudeMemory(info: AgentMemoryInfo | null): void {
    this._lastClaudeMemory = info;
    if (this._webviewReady) {
      this._postMessage({ type: 'claudeMemory', info });
    }
  }

  /** Push Codex memory info to the webview (and cache for replay on ready). */
  public postCodexMemory(info: AgentMemoryInfo | null): void {
    this._lastCodexMemory = info;
    if (this._webviewReady) {
      this._postMessage({ type: 'codexMemory', info });
    }
  }

  /** Push the chat UI config to the webview (and cache for replay on ready). */
  public postChatConfig(showViewDiffButton: boolean): void {
    this._lastChatConfig = showViewDiffButton;
    this._postStatus({ type: 'chatConfig', showViewDiffButton });
  }

  /** Push updated session stats to the status bar via the controller callback.
   * Passing `null` signals a session reset — the status bar should clear.
   */
  public postSessionStats(stats: SessionStats | null): void {
    this._onSessionStats?.(stats);
  }

  /** Optional callback invoked with fresh session stats after each turn, or null on reset. */
  private _onSessionStats?: (stats: SessionStats | null) => void;

  /** Register a callback that receives session stats after each agent turn, or null on reset. */
  public onSessionStats(cb: (stats: SessionStats | null) => void): void {
    this._onSessionStats = cb;
  }

  /**
   * Push a terminal-of-session-stats summary to the webview for the chat
   * footer card. Cached until the webview signals `ready` so a reload
   * mid-session still renders the latest footer.
   *
   * Triggered by `_trackStreaming` on the `agent_settled` event (not
   * `agent_end`) so multi-iteration tool loops don't flash a fresh footer
   * between iterations.
   */
  private _lastStatsSettled: SessionStats | undefined;
  public postSessionStatsSettled(stats: SessionStats): void {
    this._lastStatsSettled = stats;
    if (this._webviewReady) {
      this._postMessage({ type: 'sessionStatsSettled', stats });
    }
  }

  /**
   * Drop the cached footer snapshot. Called by the controller on
   * `new_session` / `switch_session` so a webview reload mid-session does
   * not replay the previous turn's footer on `ready`. The store already
   * clears its own summary item via `sessionReset`, but the host's replay
   * cache is independent and needs to be cleared in lock-step.
   */
  public clearSessionStatsSettled(): void {
    this._lastStatsSettled = undefined;
  }

  /**
   * Called by AgentController for every pi event received from the transport.
   * Forwards the raw event to the webview for rendering.
   */
  public postAgentEvent(event: RpcEvent): void {
    // A run that pi has finished for good — no retry, no follow-up — is the
    // moment of a "finished" notification (§9).
    if ((event as { type?: unknown }).type === 'agent_settled') {
      this._firePushMoment({ kind: 'finished' });
    }
    // pi's echo of a surface's own prompt does not go back to that surface.
    const owner = this._echoOwnerOf(event);

    // The phones' copy is batched and truncated, and the event goes into
    // the catch-up buffer whatever the webview is doing — a phone that
    // joins now needs it (§6.3).
    this._phone?.agentEvent(
      event,
      owner?.surface === 'phone' ? { skipDevice: owner.deviceId } : {},
    );
    if (owner?.surface === 'webview') return;

    // Serialize once for byte-accounting and forwarding.
    const serialized = JSON.stringify(event);
    const byteSize = Buffer.byteLength(serialized, 'utf8');

    if (!this._webviewReady) {
      // Drop oldest entries to stay within both count and byte limits (O(1) per entry).
      while (
        this._pendingEvents.length > 0 &&
        (
          this._pendingEvents.length >= WingmanViewProvider._MAX_PENDING_EVENTS ||
          this._pendingEventBytes + byteSize > WingmanViewProvider._MAX_PENDING_EVENT_BYTES
        )
      ) {
        const dropped = this._pendingEvents.shift();
        if (dropped) this._pendingEventBytes -= dropped.bytes;
      }
      this._pendingEvents.push({ event, bytes: byteSize });
      this._pendingEventBytes += byteSize;
      return;
    }
    this._view?.webview.postMessage({
      type: 'agentEvent',
      event: event as Record<string, unknown>,
    });
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  /**
   * The surface an event is pi's echo of the own prompt of — the user
   * message's `message_start` and `message_end` right after a prompt —
   * or none.
   */
  private _echoOwnerOf(event: RpcEvent): PromptOrigin | undefined {
    const raw = event as { type?: unknown; message?: { role?: unknown } };
    if (raw.type === 'agent_end') {
      // A prompt the run did not echo never will be — a command a pi
      // extension handled itself, say: what comes after it is not its echo.
      this._echoOwner = undefined;
      this._echoEndOwner = undefined;
      return undefined;
    }
    if (raw.message?.role !== 'user') return undefined;
    if (raw.type === 'message_start' && this._echoOwner) {
      const owner = this._echoOwner;
      this._echoOwner = undefined;
      this._echoEndOwner = owner;
      return owner;
    }
    if (raw.type === 'message_end' && this._echoEndOwner) {
      const owner = this._echoEndOwner;
      this._echoEndOwner = undefined;
      return owner;
    }
    return undefined;
  }

  private async _handleCopyToClipboard(text: string): Promise<void> {
    // Basic rate-limit: ignore bursts to reduce abuse potential.
    const now = Date.now();
    if (now - this._lastCopyAt < COPY_RATE_LIMIT_MS) {
      this._controller?.outputChannel?.appendLine(
        '[WingmanViewProvider] clipboard write rate-limited — ignoring burst',
      );
      return;
    }
    this._lastCopyAt = now;
    try {
      await vscode.env.clipboard.writeText(text);
    } catch (err) {
      this._controller?.outputChannel?.appendLine(
        `[WingmanViewProvider] clipboard write failed: ${String(err)}`,
      );
    }
  }

  private async _handleOpenExternal(url: string): Promise<void> {
    // Basic rate-limit: prevents a compromised webview from spamming browser windows.
    const now = Date.now();
    if (now - this._lastOpenExternalAt < OPEN_EXTERNAL_RATE_LIMIT_MS) {
      this._controller?.outputChannel?.appendLine(
        '[WingmanViewProvider] openExternal rate-limited — ignoring burst',
      );
      return;
    }
    this._lastOpenExternalAt = now;
    try {
      const uri = vscode.Uri.parse(url, true);
      await vscode.env.openExternal(uri);
    } catch (err) {
      this._controller?.outputChannel?.appendLine(
        `[WingmanViewProvider] openExternal failed: ${String(err)}`,
      );
    }
  }

  /**
   * Resolve a webview-supplied path against the most recently reported memory
   * `dir`. Returns the target (and whether it exists / is a dir) only if it is
   * the dir itself or strictly contained within it; otherwise null.
   *
   * A webview message must never be able to open an arbitrary filesystem path
   * (path-traversal defence). The dir is canonicalised with `fs.realpathSync`
   * (symlink-safe anchor). When the target exists it is realpath'd too, so a
   * symlink inside the dir cannot escape containment; when it does NOT exist
   * (e.g. deleted between report and click) we fall back to its resolved path
   * and still enforce containment via `path.relative` — so a stale entry reaches
   * the caller's open attempt and surfaces a non-blocking warning rather than
   * being silently dropped. Containment uses shared, platform-aware helpers
   * (`path.relative`-based) so name-prefix siblings (`/mem-evil` vs `/mem`) and
   * Windows casing are handled consistently.
   */
  private _resolveWithinMemoryDir(target: string): { target: string; exists: boolean; isDir: boolean; realDir: string } | null {
    // Every reported memory dir is an acceptable anchor (Claude Code's
    // per-project folder, Codex's machine-wide store).
    const dirs = [this._lastClaudeMemory?.dir, this._lastCodexMemory?.dir].filter(
      (d): d is string => typeof d === 'string' && d.length > 0,
    );
    if (dirs.length === 0) {
      this._controller?.outputChannel?.appendLine(
        '[WingmanViewProvider] openFile/openFolder rejected: no memory dir reported',
      );
      return null;
    }
    // Prefer the symlink-resolved target when it exists; otherwise fall back to
    // its plain resolved path so stale/deleted entries still validate + warn.
    let resolvedTarget: string;
    let exists = true;
    let isDir = false;
    try {
      resolvedTarget = fs.realpathSync(path.resolve(target));
      isDir = fs.statSync(resolvedTarget).isDirectory();
    } catch {
      // Target itself is gone. Canonicalise its PARENT (which usually still
      // exists) so symlinks above the leaf are still resolved — important where
      // the OS temp/home dir is itself a symlink (e.g. macOS /var -> /private/var)
      // — then rejoin the leaf name. Falls back to a plain resolve if even the
      // parent is gone.
      const abs = path.resolve(target);
      try {
        resolvedTarget = path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
      } catch {
        resolvedTarget = abs;
      }
      exists = false;
    }
    let resolvedAny = false;
    for (const dir of dirs) {
      let realDir: string;
      try {
        realDir = fs.realpathSync(path.resolve(dir));
      } catch {
        // This memory dir is gone / unreadable — try the next anchor.
        continue;
      }
      resolvedAny = true;
      if (isWithinOrEqualDir(realDir, resolvedTarget)) {
        return { target: resolvedTarget, exists, isDir, realDir };
      }
    }
    if (!resolvedAny) {
      // Every reported memory dir vanished (store deleted between report and
      // click) — say so, instead of blaming the path.
      this._controller?.outputChannel?.appendLine(
        '[WingmanViewProvider] openFile/openFolder rejected: memory dir realpath failed (no reported dir exists)',
      );
      return null;
    }
    this._controller?.outputChannel?.appendLine(
      `[WingmanViewProvider] openFile/openFolder rejected: path outside memory dir (${resolvedTarget})`,
    );
    return null;
  }

  /**
   * Open a shared memory file (Claude Code or Codex) in the editor. Guarded to
   * the reported memory dirs; a directory target is rejected here (use
   * openFolder). A missing file still reaches `vscode.open`, which surfaces a
   * non-blocking warning.
   */
  private async _handleOpenFile(filePath: string): Promise<void> {
    const resolved = this._resolveWithinMemoryDir(filePath);
    if (!resolved) return;
    if (resolved.isDir) {
      this._controller?.outputChannel?.appendLine(
        '[WingmanViewProvider] openFile rejected: target is a directory (use openFolder)',
      );
      return;
    }
    try {
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(resolved.target));
    } catch (err) {
      // Missing file (e.g. deleted between report and click) -> non-blocking warning.
      void vscode.window.showWarningMessage(
        `Sqowe Wingman: could not open memory file — ${String(err)}`,
      );
    }
  }

  /**
   * Reveal a shared memory folder in the OS file manager. Guarded so only a
   * reported memory dir itself can be revealed. Uses `revealFileInOS` rather
   * than `vscode.open`, which does not reliably open directories across
   * platforms/VS Code versions.
   */
  private async _handleOpenFolder(folderPath: string): Promise<void> {
    const resolved = this._resolveWithinMemoryDir(folderPath);
    if (!resolved) return;
    // Contract (OpenFolderMessage): only a memory dir *itself* may be revealed,
    // not a subdirectory within it. The anchor that validated is authoritative.
    if (!isSameDir(resolved.realDir, resolved.target)) {
      this._controller?.outputChannel?.appendLine(
        '[WingmanViewProvider] openFolder rejected: target is not the memory dir itself',
      );
      return;
    }
    if (!resolved.exists || !resolved.isDir) {
      this._controller?.outputChannel?.appendLine(
        '[WingmanViewProvider] openFolder rejected: target is not an existing directory',
      );
      return;
    }
    try {
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(resolved.target));
    } catch (err) {
      void vscode.window.showWarningMessage(
        `Sqowe Wingman: could not open memory folder — ${String(err)}`,
      );
    }
  }

  private async _handleOpenDiff(patch: string, toolCallId: string): Promise<void> {
    if (!this._diffService) {
      this._controller?.outputChannel?.appendLine(
        '[WingmanViewProvider] openDiff: DiffService not available',
      );
      return;
    }
    const cwd = this._resolveCwd();
    if (!cwd) {
      void vscode.window.showErrorMessage('Sqowe Wingman: no workspace folder open.');
      return;
    }
    try {
      await this._diffService.previewDiff(patch, cwd);
    } catch (err) {
      const message = String(err);
      this._controller?.outputChannel?.appendLine(
        `[WingmanViewProvider] openDiff failed: ${message}`,
      );
      void vscode.window.showErrorMessage(`Sqowe Wingman: could not open diff — ${message}`);
      this._postMessage({ type: 'diffError', toolCallId, reason: 'open-failed', message });
    }
  }

  /** Resolve the active workspace folder path (first folder, matching AgentController). */
  private _resolveCwd(): string | undefined {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) return undefined;
    return folders[0].uri.fsPath;
  }

  private _postMessage(message: HostMessage): void {
    this._postToWebview(message);
    // The phones' copy is filtered by the hub: a message that may not leave
    // the computer never reaches a phone (§6.2).
    this._phone?.post(message);
  }

  /**
   * Post one message to the panel alone.
   *
   * The panel's copy is the one that may be replayed when the panel opens
   * again; the phones' copy is not — a phone is not waiting for a panel to
   * open, and it has the catch-up for what it missed (§6.3).
   */
  private _postToWebview(message: HostMessage): void {
    this._view?.webview.postMessage(message);
  }

  /**
   * Post a message of the session's state: to the panel when it is ready —
   * it is given the latest state when it says `ready` — and to the phones
   * whatever the panel is doing.
   *
   * A phone is not waiting for the panel to open (§6.3): a status that
   * changed while the panel was closed must reach the phone that is looking
   * at the session now.
   */
  private _postStatus(message: HostMessage): void {
    if (this._webviewReady) this._postToWebview(message);
    this._phone?.post(message);
  }

  private async _handleSendPrompt(
    text: string,
    images?: AttachedImage[],
    meta?: { imagesDropped: number; dropReason: ImageDropReason | null },
    origin: PromptOrigin = { surface: 'webview' },
  ): Promise<void> {
    if (!this._controller) return;
    // The answer to a prompt is the business of the surface that sent it: the
    // panel is not told that a phone's prompt was refused, nor a phone that
    // the panel's was (§6.2).
    const reply = (message: PromptAcceptedMessage | PromptRejectedMessage): void => {
      if (origin.surface === 'phone') this._phone?.postTo(origin.deviceId, message);
      else this._postToWebview(message);
    };

    // Validate: must be a non-empty string when no images, or any string when images present.
    if (typeof text !== 'string') return;
    const hasImages = (images?.length ?? 0) > 0;
    const dropped = meta?.imagesDropped ?? 0;
    const dropReason = meta?.dropReason ?? null;

    if (!hasImages && text.trim().length === 0) {
      // Nothing left to send. The webview may still have attached images that
      // were dropped on the way in (an image-only prompt whose attachments
      // were all rejected), and it already shows a user turn with an image
      // badge — so the loss must be acknowledged here, or the webview would
      // wait forever for a warning that never comes.
      if (dropped > 0) {
        reply({
          type: 'promptAccepted',
          imagesSent: 0,
          imagesDropped: dropped,
          dropReason,
        });
      }
      return;
    }

    // Host-side modality gate. The validator already dropped the images when
    // the model could not take them; this is the second line of defence for
    // the case where the model changed between the validation and the send.
    // Whatever it strips is counted in the acknowledgement, so the webview is
    // never left with a silent loss.
    const modelState = this._lastModelState;
    const gateReason: ImageDropReason =
      modelState === undefined || modelState === null ? 'model-unknown' : 'modality';
    const gated = (hasImages && modelState?.supportsImages !== true) ? (images?.length ?? 0) : 0;
    const effectiveImages = gated > 0 ? undefined : images;
    const forwarded = effectiveImages?.length ?? 0;
    const totalDropped = dropped + gated;
    const totalReason: ImageDropReason | null =
      totalDropped === 0 ? null : gated > 0 ? gateReason : dropReason;

    this._controller?.outputChannel?.appendLine(
      `[WingmanViewProvider] sendPrompt: received ${hasImages ? images!.length : 0} image(s), ` +
      `forwarding ${forwarded}`,
    );

    // Length guard — only applies to non-empty text. The warning is shown on
    // the computer only for a prompt typed on the computer: nobody in front
    // of a phone sees it.
    if (text.length > 0 && Buffer.byteLength(text, 'utf8') > MAX_PROMPT_BYTES) {
      if (origin.surface === 'webview') {
        void vscode.window.showWarningMessage(
          `Sqowe Wingman: prompt exceeds the maximum allowed size (${MAX_PROMPT_BYTES} bytes).`,
        );
      }
      reply({ type: 'promptRejected', reason: 'too-large' });
      return;
    }

    // Busy gate: pi rejects a plain prompt while a turn is streaming. Until
    // Phase 2 adds steer / follow-up queueing, reject cleanly instead of
    // letting pi return an error. (Checked first so 'busy' is the clearest
    // feedback the user sees.)
    if (this._controller.isStreaming) {
      reply({ type: 'promptRejected', reason: 'busy' });
      return;
    }

    // Rate limit: reject if the last prompt was accepted too recently.
    const now = Date.now();
    if (now - this._lastPromptAt < PROMPT_RATE_LIMIT_MS) {
      reply({ type: 'promptRejected', reason: 'rate-limited' });
      return;
    }

    // In-flight gate: only one prompt at a time.
    if (this._promptInFlight) {
      reply({ type: 'promptRejected', reason: 'in-flight' });
      return;
    }

    this._lastPromptAt = now;
    this._promptInFlight = true;
    // The first user message pi reports from now on is this prompt's echo.
    this._echoOwner = origin;
    try {
      await this._controller.sendPrompt(text, effectiveImages);
      // Confirm what actually went to pi: the webview sent N images, but the
      // modality gate or the payload validation may have dropped some of
      // them. Without this the webview cannot tell that an image was lost on
      // the way to the model — and the warning it shows must name the real
      // cause, not always the model's modality.
      reply({
        type: 'promptAccepted',
        imagesSent: forwarded,
        imagesDropped: totalDropped,
        dropReason: totalReason,
      });
    } catch (err) {
      if (origin.surface === 'webview') {
        void vscode.window.showErrorMessage(String(err));
      } else {
        this._controller?.outputChannel?.appendLine(
          `[WingmanViewProvider] a prompt from the phone ${origin.deviceId} failed: ${String(err)}`,
        );
      }
      // pi did not take the prompt: there is no echo to wait for.
      if (this._echoOwner === origin) this._echoOwner = undefined;
      reply({ type: 'promptRejected', reason: 'error' });
    } finally {
      this._promptInFlight = false;
    }
  }

  private _buildHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('base64');

    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview', 'assets', 'main.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview', 'assets', 'main.css'),
    );

    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} https: blob:`,
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>Sqowe Wingman</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

/** An answer without its message type and id — what the broker settles with. */
function answerValueOf(answer: UiDialogAnswerMessage): UiDialogAnswerValue {
  if (answer.cancelled === true) return { cancelled: true };
  if (typeof answer.confirmed === 'boolean') return { confirmed: answer.confirmed };
  return { value: answer.value ?? '' };
}

/**
 * The withdrawal of a card, with the answer that counts when another surface
 * answered — the card shows what it was.
 */
function cancelNote(
  id: string,
  reason: UiDialogCancelMessage['reason'],
  settled?: DialogSettlement,
): UiDialogCancelMessage {
  return { type: 'uiDialogCancel', id, reason, ...(settled ? { answer: settled.answer } : {}) };
}
