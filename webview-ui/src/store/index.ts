/**
 * Zustand store — accumulates pi RPC events into typed chat state.
 *
 * All mutation goes through `dispatchEvents(events[])` which is called
 * from the animation-frame coalescer in App.tsx, never on every raw delta.
 */

import { create } from 'zustand';
import type { RpcEvent } from '../../../src/agent/transport';
import type { PiCommand, ModelState, InstructionFilesInfo, AgentMemoryInfo, UiDialogMessage, UiDialogCancelMessage, UiDialogAnswerValue, UiDialogOption, SessionStats, PairingCodeMessage, PairingCodeStatus } from '../../../src/shared/messages';
import { buildMultiSelectReply } from '../../../src/shared/dialog-options';
import { MAX_DIALOG_ANSWER_CHARS, MAX_EDITOR_ANSWER_CHARS } from '../../../src/shared/limits';
import { REMOTE_TRANSCRIPT_CUT_ROLE } from '../../../src/shared/remote-allow-list';

// ─── Domain types ─────────────────────────────────────────────────────────────

export type ContentBlock =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string; collapsed: boolean };

export interface UserItem {
  itemKind: 'user';
  id: string;
  text: string;
  /** Attached image MIME types (for transcript display; data not stored here). */
  imageCount?: number;
  timestamp: number;
}

export interface AssistantItem {
  itemKind: 'assistant';
  /** Matches the toolCallId of tools spawned during this message's turn. */
  id: string;
  blocks: ContentBlock[];
  isComplete: boolean;
  timestamp: number;
}

export interface ToolRunItem {
  itemKind: 'tool';
  /** pi's toolCallId — used to correlate start/update/end events. */
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** Accumulated partial output (replaced, not appended, on each update). */
  partialOutput: string;
  /** Set on tool_execution_end. */
  finalOutput: string | null;
  /** Raw result details (preserved for Phase 4 diff service). */
  details: Record<string, unknown> | null;
  isError: boolean;
  isComplete: boolean;
  /**
   * A card restored from the transcript whose `toolResult` has not arrived.
   *
   * A restored card is `isComplete` — it is history — but while its result
   * is missing, the tool may still be running: a transcript read in the
   * middle of a turn holds the call and not yet its result. Only such a card,
   * or one that is still running, is taken over by a `tool_execution_start`
   * for the same call.
   */
  awaitingResult?: boolean;
  /** Set when a diff open or apply operation fails for this tool card. */
  diffError: string | null;
}

export interface SystemItem {
  itemKind: 'system';
  id: string;
  text: string;
  level: 'info' | 'warning' | 'error';
}

/**
 * A blocking question from a pi extension, rendered as a card in the transcript
 * instead of a native quick pick (docs/design/in-chat-question-cards.md).
 *
 * The card is interactive while `status` is `'open'` and becomes a record of what
 * happened once it is not. It stays in the transcript either way — the question
 * belongs with the turn that raised it.
 *
 * pi is *blocked* on an open card, so exactly one answer may leave the webview.
 * `status` is what enforces that: every send path checks it first, and the store
 * flips it in the same update that queues the outgoing answer.
 */
export interface QuestionCardItem {
  itemKind: 'question';
  /** pi's request id. Opaque here; echoed back so the host can correlate. */
  id: string;
  kind: UiDialogMessage['kind'];
  question: string;
  header?: string;
  options: UiDialogOption[];
  instructions?: string;
  /** `multiSelect` only: the card offers a field for the user's own text. */
  allowsCustomText?: boolean;
  /** `text` only: the sender's hint for the field — a plain `input`'s placeholder. */
  placeholder?: string;
  /**
   * The question is exact text, not markdown — a question VS Code shows in
   * its own dialog, such as a permission prompt with the command it asks
   * about (design doc §15.16).
   */
  plainText?: boolean;
  /** When pi stops waiting for the answer, in epoch milliseconds. */
  expiresAt?: number;
  /**
   * `open`      — awaiting the user; the only state that accepts input.
   * `answered`  — the user chose; `answer` holds what was sent.
   * `dismissed` — the user declined, cancelling the sender's questionnaire.
   * `withdrawn` — the host took it back (timeout / reset / agent stopped, or
   *               another surface answered it — first, or before this one).
   */
  status: 'open' | 'answered' | 'dismissed' | 'withdrawn';
  /** Why the host withdrew the card. Only set when `status` is `'withdrawn'`. */
  withdrawnReason?: UiDialogCancelMessage['reason'];
  /**
   * The phone could not hand the last answer to the computer: the card is
   * open again, and says so (design doc §15.14). Shown only while open.
   */
  notSent?: boolean;
  /**
   * What was sent back, kept for the transcript record. For `select` this is the
   * chosen option's `raw`; for `multiSelect`, the comma-separated indices; for
   * `text` and `editor`, the text the user wrote.
   */
  answer?: string;
  /** `confirm` only: the Yes (true) or No (false) that was sent back. */
  confirmed?: boolean;
  /**
   * The answer that counts, given on another surface — VS Code or a phone.
   * Set on a card withdrawn as `answeredElsewhere` or `alreadyAnswered`, so
   * that the record shows what the question was answered with (design doc
   * §7.2). A long text arrives cut.
   */
  outcome?: UiDialogAnswerValue;
  /**
   * The text typed so far — the answer on a `text` card, the text of an
   * `editor` card (it starts as the sender's prefill), or the own-text field
   * on a `multiSelect` card with `allowsCustomText`.
   *
   * Held in the store rather than in the component: the transcript is
   * virtualised, so a card that scrolls out of view is unmounted, and a local
   * `useState` would take the half-typed answer with it.
   */
  draft?: string;
  /**
   * Whether the option list a `text` card repeats is expanded.
   *
   * In the store for the same reason as `draft`: the reference list is what a
   * user scrolls back to while composing an answer, and a virtualised row that
   * unmounts must not close it under them.
   */
  referenceExpanded?: boolean;
  /** Indices (1-based) ticked so far on a multiSelect card, before submitting. */
  selected: number[];
  /**
   * True once the answered card has been re-expanded by the user. An answered
   * card collapses to the question plus the chosen row; this reveals the rest.
   */
  expanded: boolean;
  timestamp: number;
}

/**
 * End-of-turn summary footer (Kiro-style one-liner). Owned by the host:
 * sent on `agent_settled` via the `sessionStatsSettled` message. The
 * store replaces any prior `SummaryItem` in place — there's always at
 * most one summary in the transcript, the most recent.
 *
 * `id` is stable (`'summary-final'`) so the `MessageList` virtualised
 * scroll position stays consistent across replaces.
 */
export interface SummaryItem {
  itemKind: 'summary';
  id: 'summary-final';
  stats: SessionStats;
  timestamp: number;
}

/**
 * A pairing code — the QR code a phone scans to be paired.
 *
 * The host owns the attempt: it sends the matrix, and the same id again
 * when the attempt moves on — the phone asked, the user approved, refused,
 * or the code ran out. The card stays in the transcript: the code is part of
 * what happened in this window.
 *
 * A card that is still **live** — the code can be scanned, or a phone is
 * being paired with it — is not part of the conversation, and it survives a
 * new session or a switch to another one: the code is still valid, and the
 * user may be about to scan it.
 */
export interface PairingCardItem {
  itemKind: 'pairing';
  /** The pairing attempt's id. */
  id: string;
  /** The QR matrix — one string per row, '0' or '1'. */
  rows: string[];
  /** The link the QR code carries. */
  link: string;
  /** When the code stops being valid, epoch milliseconds. */
  expiresAt: number;
  /** Where the attempt stands. */
  status: PairingCodeStatus;
  /** The name the phone asked to be paired under, once it has asked. */
  deviceName?: string;
  timestamp: number;
}

/** Whether a pairing card is still live: its code can be scanned, or is in use. */
function isLivePairingCard(item: ChatItem): item is PairingCardItem {
  return item.itemKind === 'pairing' && (item.status === 'waiting' || item.status === 'requested');
}

export type ChatItem =
  | UserItem
  | AssistantItem
  | ToolRunItem
  | SystemItem
  | QuestionCardItem
  | PairingCardItem
  | SummaryItem;

// ── Restoring a stored session into ChatItems ───────────────────────
//
// `get_messages` returns pi `AgentMessage` objects (see rpc.md "Message
// Types"), a different shape from the live `tool_execution_*` event stream.
// To make a restored transcript render identically to a live one, we
// reconstruct the same ChatItem shapes: assistant `toolCall` blocks become
// ToolRunItem cards, and the matching `toolResult` message fills in each
// card's output. `bashExecution` messages (from pi's `bash` RPC command)
// render as completed bash cards.

/**
 * The last tool card for a call id — the one a run's events belong to.
 *
 * A provider may reuse call ids across turns, and a run that reuses one
 * has a card of its own: its updates and its end go to that card, not to
 * the finished card of an earlier turn.
 */
function lastToolCard(items: ChatItem[], callId: string): ToolRunItem | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item?.itemKind === 'tool' && item.toolCallId === callId) return item;
  }
  return undefined;
}

/** Build a completed ToolRunItem from an assistant `toolCall` content block. */
function toolCallBlockToItem(block: Record<string, unknown>): ToolRunItem {
  return {
    itemKind: 'tool',
    toolCallId: String(block['id'] ?? ''),
    toolName: String(block['name'] ?? ''),
    args: (block['arguments'] as Record<string, unknown>) ?? {},
    partialOutput: '',
    finalOutput: null, // filled in when the matching toolResult arrives
    details: null,
    diffError: null,
    isError: false,
    isComplete: true, // historical tool calls are always complete
    awaitingResult: true, // until the matching toolResult arrives
  };
}

/**
 * Append the ChatItem(s) for one stored AgentMessage to `items`, threading
 * tool calls through `toolsByCallId` so a later `toolResult` message can fill
 * in the matching card's output/details. One assistant message can yield an
 * assistant bubble plus several tool cards, so this appends rather than
 * returning a single item.
 */
function appendAgentMessage(
  items: ChatItem[],
  toolsByCallId: Map<string, ToolRunItem>,
  msg: Record<string, unknown>,
): void {
  const role = msg['role'] as string | undefined;
  const timestamp = typeof msg['timestamp'] === 'number' ? (msg['timestamp'] as number) : Date.now();

  if (role === 'user') {
    const content = msg['content'];
    const text = typeof content === 'string' ? content : extractTextFromContent(content);
    items.push({ itemKind: 'user', id: nextId(), text, timestamp });
    return;
  }

  // The phone's transcript leaves the oldest messages out when it is too
  // long to send, and says so in their place (remote-allow-list.ts).
  if (role === REMOTE_TRANSCRIPT_CUT_ROLE) {
    const omitted = typeof msg['omitted'] === 'number' ? msg['omitted'] : 0;
    items.push({
      itemKind: 'system',
      id: nextId(),
      text:
        `${omitted} earlier message${omitted === 1 ? '' : 's'} of this conversation ` +
        `${omitted === 1 ? 'is' : 'are'} not shown on the phone — the whole conversation is in VS Code.`,
      level: 'info',
    });
    return;
  }

  if (role === 'assistant') {
    const content = msg['content'];
    const blocks: ContentBlock[] = [];
    const toolCards: ToolRunItem[] = [];
    if (Array.isArray(content)) {
      for (const block of content as Array<Record<string, unknown>>) {
        const t = block['type'];
        if (t === 'text' && typeof block['text'] === 'string') {
          blocks.push({ kind: 'text', text: block['text'] as string });
        } else if (t === 'thinking' && typeof block['thinking'] === 'string') {
          blocks.push({ kind: 'thinking', text: block['thinking'] as string, collapsed: true });
        } else if (t === 'toolCall') {
          toolCards.push(toolCallBlockToItem(block));
        }
      }
    }
    // Emit an assistant bubble only when it carries visible text/thinking; a
    // message that is purely tool calls renders as its tool cards alone.
    if (blocks.length > 0) {
      items.push({ itemKind: 'assistant', id: nextId(), blocks, isComplete: true, timestamp });
    }
    for (const card of toolCards) {
      items.push(card);
      if (card.toolCallId) toolsByCallId.set(card.toolCallId, card);
    }
    return;
  }

  if (role === 'toolResult') {
    const callId = String(msg['toolCallId'] ?? '');
    const output = extractTextFromContent(msg['content']);
    const details =
      typeof msg['details'] === 'object' && msg['details'] !== null
        ? (msg['details'] as Record<string, unknown>)
        : null;
    const isError = Boolean(msg['isError']);
    const card = toolsByCallId.get(callId);
    if (card) {
      // Mutate the already-pushed card in place (same object reference).
      card.finalOutput = output;
      card.awaitingResult = false;
      card.isError = isError;
      if (details) card.details = details;
    } else {
      // Orphan result with no captured call — render standalone so output
      // isn't silently dropped.
      items.push({
        itemKind: 'tool',
        toolCallId: callId,
        toolName: String(msg['toolName'] ?? ''),
        args: {},
        partialOutput: '',
        finalOutput: output,
        details,
        diffError: null,
        isError,
        isComplete: true,
      });
    }
    return;
  }

  if (role === 'bashExecution') {
    const exitCode = typeof msg['exitCode'] === 'number' ? (msg['exitCode'] as number) : 0;
    items.push({
      itemKind: 'tool',
      toolCallId: nextId(),
      toolName: 'bash',
      args: { command: msg['command'] ?? '' },
      partialOutput: '',
      finalOutput: typeof msg['output'] === 'string' ? (msg['output'] as string) : '',
      details: null,
      diffError: null,
      isError: exitCode !== 0,
      isComplete: true,
    });
    return;
  }
  // Unknown roles are ignored.
}

// ─── Store shape ──────────────────────────────────────────────────────────────

// ─── UI protocol state ────────────────────────────────────────────────────────

/** An active status entry from pi's setStatus() call. */
export interface UiStatusEntry {
  key: string;
  text: string;
}

/** An active widget block from pi's setWidget() call. */
export interface UiWidget {
  key: string;
  lines: string[];
  placement: 'aboveEditor' | 'belowEditor';
}

/**
 * An answer the store has decided on, waiting to be posted to the host.
 * Mirrors `UiDialogAnswerMessage`'s payload without the `type` tag, which
 * App.tsx adds when it posts.
 */
export type UiDialogAnswer =
  | { id: string; value: string }
  | { id: string; confirmed: boolean }
  | { id: string; cancelled: true };

interface ChatState {
  items: ChatItem[];
  /**
   * Counts how many times the transcript was replaced wholesale.
   *
   * The message list caches its row heights by index, so it has to know when
   * the rows it measured are no longer the rows on screen — a restored or
   * switched session, a reset. The item ids alone cannot say that reliably
   * (two sessions can start with the same message), so the store says it.
   */
  transcriptEpoch: number;
  isStreaming: boolean;
  /** id of the AssistantItem currently being streamed (null when idle). */
  _currentAssistantId: string | null;
  /** Slash commands available in this session (from get_commands). */
  commands: PiCommand[];
  /**
   * Whether pi's command list has arrived. An empty list that has not arrived
   * yet is not the same as a workspace without commands — in the first case a
   * slash command may exist that the composer cannot classify yet.
   */
  commandsLoaded: boolean;
  /** Whether the active model accepts image input (from modelState message). */
  supportsImages: boolean;
  /** Human-readable name of the active model (for UI messaging). */
  modelName: string | null;
  /** Whether to show the View Diff button on completed edit tool cards (from chatConfig message). */
  showViewDiffButton: boolean;
  /**
   * Resolved instruction files from pi's bundled extension.
   * null  = info unavailable (old pi, extension load failure, timeout).
   * undefined = not yet received (initial state before first session start).
   */
  instructionFiles: InstructionFilesInfo | null | undefined;
  /**
   * Claude Code project memory shared into pi (read-only). null = no memory
   * folder / unreadable; undefined = not yet received.
   */
  claudeMemory: AgentMemoryInfo | null | undefined;
  /**
   * Codex local memories shared into pi (read-only). null = no memory store /
   * unreadable; undefined = not yet received.
   */
  codexMemory: AgentMemoryInfo | null | undefined;
  /** Active status entries from pi's setStatus() calls (keyed by statusKey). */
  uiStatuses: UiStatusEntry[];
  /** Active widget blocks from pi's setWidget() calls (keyed by widgetKey). */
  uiWidgets: UiWidget[];
  /** Optional subtitle from pi's setTitle() call. */
  uiTitle: string | null;
  /** Pending pre-fill text from pi's set_editor_text() call. */
  uiEditorText: string | null;
  /**
   * Manual expand/collapse overrides for tool cards, keyed by toolCallId.
   * Absent key = follow the auto default (expanded while running, collapsed
   * once done). A boolean = the user's explicit toggle, which then sticks.
   * Held in the store (not local component state) so it survives the
   * unmount/remount react-window does as cards scroll out of the viewport
   * during streaming — otherwise auto-scroll would wipe a manual toggle.
   */
  toolCardExpanded: Record<string, boolean>;
  /**
   * Answers ready to be posted to the host, oldest first.
   *
   * The store stays pure — it never calls `vscode.postMessage` itself, so it
   * remains testable without a host and matches how every other outbound message
   * is sent from a component. App.tsx drains this after each update and clears it
   * via `flushDialogAnswers`. Queued (not a single slot) because two cards can be
   * settled in one update when a session reset withdraws a backlog.
   */
  pendingDialogAnswers: UiDialogAnswer[];
}

interface ChatActions {
  /** Append a user message immediately when the user presses Send. */
  addUserMessage: (text: string, imageCount?: number) => void;
  /**
   * Show a pairing code, or update the one already shown.
   *
   * The host sends the same id again as the attempt moves on, so the card is
   * replaced in place rather than added again.
   */
  addPairingCard: (card: PairingCodeMessage) => void;
  /** Collapse / expand a thinking block. */
  toggleThinking: (itemId: string, blockIndex: number) => void;
  /** Set a diff error on a tool card (from host diffError message). */
  setDiffError: (toolCallId: string, message: string) => void;
  /** Record a manual expand/collapse override for a tool card (keyed by toolCallId). */
  setToolCardExpanded: (toolCallId: string, expanded: boolean) => void;

  // ── Question cards ────────────────────────────────────────────────

  /**
   * Add a question card to the transcript (from a `uiDialog` host message).
   * A card whose id is already present is ignored rather than duplicated — the
   * host re-posts open cards when the webview reloads.
   */
  addQuestionCard: (dialog: UiDialogMessage) => void;
  /**
   * The answer to a card did not reach the computer — the phone's channel
   * could not send it. The card is open again, with what was picked or typed
   * kept, so that it can be answered again.
   */
  reopenQuestionCard: (id: string) => void;
  /** Toggle one option on a multiSelect card. No-op unless the card is open. */
  toggleQuestionOption: (id: string, index: number) => void;
  /**
   * Answer a card and queue the reply for the host.
   *
   * `value` must be the chosen option's `raw` for a `select` card, or
   * comma-separated 1-based indices for a `multiSelect` — senders parse their own
   * encoding back out and read anything else as a dismissal. Callers should use
   * `submitQuestionSelection` for multiSelect rather than building the string.
   *
   * No-op unless the card is open, so a double click cannot answer twice.
   */
  answerQuestionCard: (id: string, value: string) => void;
  /** Answer a `confirm` card Yes (true) or No (false). No-op unless it is open. */
  answerQuestionConfirm: (id: string, confirmed: boolean) => void;
  /**
   * Submit a multiSelect card: comma-separated indices, plus the own-text
   * field's draft after `; ` when the card offers one and it is not blank.
   */
  submitQuestionSelection: (id: string) => void;
  /**
   * Record the text typed on a `text` card, or into a `multiSelect` card's
   * own-text field (only on a card with `allowsCustomText`).
   *
   * Kept in the store rather than in the card component: the message list is
   * virtualised, so a card that scrolls out of view is unmounted, and a local
   * `useState` would lose the half-typed answer.
   */
  setQuestionDraft: (id: string, text: string) => void;
  /** Expand or collapse the reference option list on a `text` card. */
  setQuestionReferenceExpanded: (id: string, expanded: boolean) => void;
  /**
   * Submit the text written on a `text` or `editor` card.
   *
   * The text goes to the sender verbatim — it *is* the answer, not a reference
   * to an option. A blank answer is not sent on a card the sender drew from an
   * option list: the sender behind a "Type something." row reads an empty reply
   * as "go back to the options" and re-asks the question, so sending one would
   * silently reopen it. A plain `input` (`plainText`) and an `editor` take an
   * empty text, as VS Code's own input box and editor do. A text longer than
   * the host would take is not sent either.
   */
  submitQuestionText: (id: string, text: string) => void;
  /** Dismiss a card, cancelling the sender's whole questionnaire. */
  dismissQuestionCard: (id: string) => void;
  /**
   * Mark a card withdrawn by the host; sends nothing (the host already settled
   * it). `answer` is the answer that counts, when another surface gave it.
   *
   * Only an open card is withdrawn — except for `alreadyAnswered`, which is
   * the reply to this surface's own answer: the card took itself for answered,
   * and was not.
   */
  withdrawQuestionCard: (
    id: string,
    reason: UiDialogCancelMessage['reason'],
    answer?: UiDialogAnswerValue,
  ) => void;
  /** Expand or collapse an answered card's full option list. */
  setQuestionCardExpanded: (id: string, expanded: boolean) => void;
  /** Drop the queued answers App.tsx has just posted. */
  flushDialogAnswers: () => void;
  /** Replace the current slash commands list. */
  setCommands: (commands: PiCommand[]) => void;
  /** Update model capabilities from a modelState host message. */
  setModelState: (state: ModelState | null) => void;
  /** Update the chat UI config (View Diff button visibility) from a chatConfig host message. */
  setChatConfig: (showViewDiffButton: boolean) => void;
  /** Update resolved instruction files from an instructionFiles host message. */
  setInstructionFiles: (info: InstructionFilesInfo | null) => void;
  /** Update shared Claude Code memory from a claudeMemory host message. */
  setClaudeMemory: (info: AgentMemoryInfo | null) => void;
  /** Update shared Codex memory from a codexMemory host message. */
  setCodexMemory: (info: AgentMemoryInfo | null) => void;
  /** Replace the chat footer summary with a fresh terminal-of-session snapshot.
   *  Always replaces the prior summary (one footer per transcript). */
  setSessionStatsSettled: (stats: SessionStats) => void;
  /** Set or clear a status entry (key → text | null). */
  setUiStatus: (key: string, text: string | null) => void;
  /** Set or clear a widget block (key → lines[] | null). */
  setUiWidget: (key: string, lines: string[] | null, placement: 'aboveEditor' | 'belowEditor') => void;
  /** Set the UI subtitle from pi's setTitle(). */
  setUiTitle: (title: string) => void;
  /** Set the pending composer pre-fill text; pass null to clear after consuming. */
  setUiEditorText: (text: string | null) => void;
  /**
   * Clear the rendered transcript and per-turn state when the session is
   * replaced by a fresh, empty one. The slash command list is left intact
   * (it is project-scoped and managed separately via setCommands).
   */
  resetSession: () => void;
  /**
   * Replace the entire transcript with messages from a loaded session.
   * Called after switching sessions.
   */
  setMessages: (messages: unknown[]) => void;
  /**
   * Process a batch of raw pi RPC events in one store update.
   * Called from the rAF coalescer — never call per-delta.
   */
  dispatchEvents: (events: RpcEvent[]) => void;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Coerce an untrusted `showViewDiffButton` value (from the host message stream)
 * to a boolean, defaulting to `true` for anything that isn't an explicit
 * `false`. Defends against contract drift / malformed messages so the UI never
 * hides the View Diff button unintentionally.
 */
export function normalizeShowViewDiffButton(raw: unknown): boolean {
  return raw === false ? false : true;
}

let _idCounter = 0;
function nextId(): string {
  return `item-${++_idCounter}`;
}

function extractTextFromContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter((c): c is { type: string; text: string } => typeof c === 'object' && c !== null && 'text' in c)
    .map((c) => c.text)
    .join('');
}

/**
 * A user turn from pi's record of a user message — the transcript's, or the
 * echo of a prompt typed on the other surface.
 */
function userItemFrom(msg: Record<string, unknown>): UserItem | undefined {
  const content = msg['content'];
  const text = typeof content === 'string' ? content : extractTextFromContent(content);
  const imageCount = Array.isArray(content)
    ? content.filter((c) => typeof c === 'object' && c !== null && (c as { type?: unknown }).type === 'image').length
    : 0;
  if (!text && imageCount === 0) return undefined;
  const timestamp = typeof msg['timestamp'] === 'number' ? msg['timestamp'] : Date.now();
  return {
    itemKind: 'user',
    id: nextId(),
    text,
    ...(imageCount ? { imageCount } : {}),
    timestamp,
  };
}

function applyEvent(state: ChatState, event: RpcEvent): void {
  switch (event.type) {
    case 'agent_start':
      state.isStreaming = true;
      break;

    case 'agent_end':
      state.isStreaming = false;
      state._currentAssistantId = null;
      break;

    case 'message_start': {
      const msg = event.message as { role?: string; timestamp?: number } | undefined;
      if (msg?.role === 'user') {
        // A prompt typed on the other surface — the phone, or VS Code on the
        // phone — shown from pi's own record of it. The host does not send a
        // surface pi's echo of its own prompt: that one is on screen from
        // the moment it was sent (design doc §15.14).
        state.items = state.items.filter((i) => i.itemKind !== 'summary');
        const user = userItemFrom(event.message as Record<string, unknown>);
        if (user) state.items.push(user);
        break;
      }
      if (msg?.role === 'assistant') {
        const id = nextId();
        state._currentAssistantId = id;
        state.items.push({
          itemKind: 'assistant',
          id,
          blocks: [],
          isComplete: false,
          timestamp: msg.timestamp ?? Date.now(),
        });
      }
      break;
    }

    case 'message_update': {
      if (!state._currentAssistantId) break;
      const item = state.items.find(
        (i): i is AssistantItem =>
          i.itemKind === 'assistant' && i.id === state._currentAssistantId,
      );
      if (!item) break;

      const delta = event.assistantMessageEvent as
        | { type: string; delta?: string; content?: string; thinking?: string }
        | undefined;

      if (!delta) break;

      switch (delta.type) {
        case 'text_start':
          item.blocks.push({ kind: 'text', text: '' });
          break;

        case 'text_delta': {
          const last = item.blocks[item.blocks.length - 1];
          if (last?.kind === 'text') {
            last.text += delta.delta ?? '';
          } else {
            item.blocks.push({ kind: 'text', text: delta.delta ?? '' });
          }
          break;
        }

        case 'text_end': {
          // Authoritative full text from pi — overwrite the streamed value.
          const last = item.blocks[item.blocks.length - 1];
          if (last?.kind === 'text' && delta.content !== undefined) {
            last.text = delta.content;
          }
          break;
        }

        case 'thinking_start':
          item.blocks.push({ kind: 'thinking', text: '', collapsed: true });
          break;

        case 'thinking_delta': {
          const last = item.blocks[item.blocks.length - 1];
          if (last?.kind === 'thinking') {
            last.text += delta.delta ?? '';
          } else {
            item.blocks.push({ kind: 'thinking', text: delta.delta ?? '', collapsed: true });
          }
          break;
        }

        case 'thinking_end': {
          const last = item.blocks[item.blocks.length - 1];
          if (last?.kind === 'thinking' && delta.thinking !== undefined) {
            last.text = delta.thinking;
          }
          break;
        }

        case 'done':
          item.isComplete = true;
          break;

        case 'error':
          item.isComplete = true;
          break;
      }
      break;
    }

    case 'message_end': {
      if (!state._currentAssistantId) break;
      const item = state.items.find(
        (i): i is AssistantItem =>
          i.itemKind === 'assistant' && i.id === state._currentAssistantId,
      );
      if (item) {
        item.isComplete = true;
        // Use the authoritative message content if we have it.
        const msg = event.message as {
          role?: string;
          content?: unknown;
          timestamp?: number;
        } | undefined;
        if (msg?.role === 'assistant' && Array.isArray(msg.content)) {
          // Rebuild blocks from the final message (authoritative over streamed deltas).
          const blocks: ContentBlock[] = [];
          for (const block of msg.content as Array<{ type: string; text?: string; thinking?: string }>) {
            if (block.type === 'text' && block.text !== undefined) {
              blocks.push({ kind: 'text', text: block.text });
            } else if (block.type === 'thinking' && block.thinking !== undefined) {
              blocks.push({ kind: 'thinking', text: block.thinking, collapsed: true });
            }
          }
          if (blocks.length > 0) item.blocks = blocks;
        }
        state._currentAssistantId = null;
      }
      break;
    }

    case 'tool_execution_start': {
      // A card for this call may already be there: a transcript restored in
      // the middle of a turn holds the assistant's `toolCall` block, and it
      // renders as a card before the tool's own events arrive. The run
      // takes that card over rather than adding a second one beside it.
      //
      // Only an unfinished card is taken over — one that is still running,
      // or one restored from the transcript whose result has not arrived —
      // and only the last one: a provider that reuses call ids across turns
      // must not have a finished card of an earlier turn reopened, whether
      // it ended with output or without.
      const callId = String(event.toolCallId ?? '');
      let existing = -1;
      if (callId) {
        for (let i = state.items.length - 1; i >= 0; i--) {
          const item = state.items[i];
          if (item?.itemKind !== 'tool' || item.toolCallId !== callId) continue;
          if (!item.isComplete || item.awaitingResult === true) existing = i;
          break;
        }
      }
      if (existing !== -1) {
        const card = state.items[existing] as ToolRunItem;
        state.items[existing] = {
          ...card,
          toolName: String(event.toolName ?? card.toolName),
          args: (event.args as Record<string, unknown>) ?? card.args,
          partialOutput: '',
          finalOutput: null,
          isError: false,
          isComplete: false,
          awaitingResult: false,
        };
        break;
      }
      const run: ToolRunItem = {
        itemKind: 'tool',
        toolCallId: String(event.toolCallId ?? ''),
        toolName: String(event.toolName ?? ''),
        args: (event.args as Record<string, unknown>) ?? {},
        partialOutput: '',
        finalOutput: null,
        details: null,
        diffError: null,
        isError: false,
        isComplete: false,
      };
      state.items.push(run);
      break;
    }

    case 'tool_execution_update': {
      const run = lastToolCard(state.items, String(event.toolCallId ?? ''));
      if (!run) break;
      // partialResult.content is accumulated (not a delta) — replace, not append.
      const partial = event.partialResult as { content?: unknown } | undefined;
      run.partialOutput = extractTextFromContent(partial?.content);
      break;
    }

    case 'tool_execution_end': {
      const run = lastToolCard(state.items, String(event.toolCallId ?? ''));
      if (!run) break;
      const result = event.result as { content?: unknown; details?: Record<string, unknown> } | null;
      run.finalOutput = result ? extractTextFromContent(result.content) : null;
      run.details = result?.details ?? null;
      run.isError = Boolean(event.isError);
      run.isComplete = true;
      // The result is here — a restored card that waited for it does not
      // wait any more, however it got it.
      run.awaitingResult = false;
      break;
    }

    case 'compaction_start': {
      state.items.push({
        itemKind: 'system',
        id: nextId(),
        text: 'Compacting conversation…',
        level: 'info',
      });
      break;
    }

    case 'compaction_end': {
      // Replace the "compacting" notice with the result.
      const last = state.items[state.items.length - 1];
      if (last?.itemKind === 'system' && last.text.startsWith('Compacting')) {
        state.items.pop();
      }
      const result = event.result as { summary?: string } | null;
      const aborted = Boolean(event.aborted);
      const text = aborted
        ? 'Compaction aborted.'
        : result?.summary
          ? `Compacted: ${result.summary}`
          : 'Conversation compacted.';
      state.items.push({ itemKind: 'system', id: nextId(), text, level: 'info' });
      break;
    }

    case 'auto_retry_start': {
      state.items.push({
        itemKind: 'system',
        id: nextId(),
        text: `Retrying (attempt ${String(event.attempt ?? '?')} of ${String(event.maxAttempts ?? '?')})…`,
        level: 'warning',
      });
      break;
    }

    case 'auto_retry_end': {
      if (!event.success) {
        state.items.push({
          itemKind: 'system',
          id: nextId(),
          text: `Failed after retries: ${String(event.finalError ?? 'unknown error')}`,
          level: 'error',
        });
      }
      break;
    }
  }
}

// ─── Store ────────────────────────────────────────────────────────────────────

/**
 * Whether a written answer may be empty.
 *
 * A plain `input` and an `editor` take an empty text, as VS Code's own input
 * box and editor do. A `text` card drawn from an option list does not: its
 * sender reads an empty reply as "go back to the options".
 */
export function acceptsEmptyText(card: Pick<QuestionCardItem, 'kind' | 'plainText'>): boolean {
  return card.kind === 'editor' || card.plainText === true;
}

/**
 * The longest written answer the host takes for a card — an editor's text is
 * the text it was given, edited, and may be far longer than any other answer.
 */
export function answerLimitOf(card: Pick<QuestionCardItem, 'kind'>): number {
  return card.kind === 'editor' ? MAX_EDITOR_ANSWER_CHARS : MAX_DIALOG_ANSWER_CHARS;
}

export const useChatStore = create<ChatState & ChatActions>()((set) => ({
  items: [],
  transcriptEpoch: 0,
  isStreaming: false,
  _currentAssistantId: null,
  commands: [],
  commandsLoaded: false,
  supportsImages: false,
  modelName: null,
  showViewDiffButton: true,
  uiStatuses: [],
  uiWidgets: [],
  uiTitle: null,
  uiEditorText: null,
  toolCardExpanded: {},
  pendingDialogAnswers: [],
  instructionFiles: undefined,
  claudeMemory: undefined,
  codexMemory: undefined,

  // ── Pairing cards ────────────────────────────────────────────────

  addPairingCard: (card: PairingCodeMessage) =>
    set((state) => {
      const existing = state.items.find(
        (i) => i.itemKind === 'pairing' && i.id === card.id,
      );
      const next: PairingCardItem = {
        itemKind: 'pairing',
        id: card.id,
        rows: [...card.rows],
        link: card.link,
        expiresAt: card.expiresAt,
        status: card.status,
        ...(card.deviceName !== undefined ? { deviceName: card.deviceName } : {}),
        timestamp: existing && existing.itemKind === 'pairing' ? existing.timestamp : Date.now(),
      };
      if (!existing) return { items: [...state.items, next] };
      // The same attempt, further along: the card is replaced in place, so
      // the transcript does not grow a second copy of the same code.
      return {
        items: state.items.map((item) => (item === existing ? next : item)),
      };
    }),

  addUserMessage: (text, imageCount) =>
    set((state) => ({
      items: [
        // A new turn invalidates the previous turn's footer card: leaving it
        // would float the summary in the middle of the transcript until the
        // next agent_settled. Drop any prior summary here so the new user
        // message lands on a clean tail.
        ...state.items.filter((i) => i.itemKind !== 'summary'),
        {
          itemKind: 'user',
          id: nextId(),
          text,
          ...(imageCount ? { imageCount } : {}),
          timestamp: Date.now(),
        } satisfies UserItem,
      ],
    })),

  toggleThinking: (itemId, blockIndex) =>
    set((state) => ({
      items: state.items.map((item) => {
        if (item.itemKind !== 'assistant' || item.id !== itemId) return item;
        const blocks = item.blocks.map((b, i) => {
          if (i !== blockIndex || b.kind !== 'thinking') return b;
          return { ...b, collapsed: !b.collapsed };
        });
        return { ...item, blocks };
      }),
    })),

  setDiffError: (toolCallId: string, message: string) =>
    set((state) => ({
      items: state.items.map((item) => {
        if (item.itemKind !== 'tool' || item.toolCallId !== toolCallId) return item;
        return { ...item, diffError: message };
      }),
    })),

  setToolCardExpanded: (toolCallId: string, expanded: boolean) =>
    set((state) => ({
      toolCardExpanded: { ...state.toolCardExpanded, [toolCallId]: expanded },
    })),

  // ── Question cards ────────────────────────────────────────────────

  addQuestionCard: (dialog: UiDialogMessage) =>
    set((state) => {
      // The host re-posts open cards on reload; keep the existing item so any
      // ticked checkboxes survive rather than resetting the user's progress.
      if (state.items.some((i) => i.itemKind === 'question' && i.id === dialog.id)) {
        return {};
      }
      const card: QuestionCardItem = {
        itemKind: 'question',
        id: dialog.id,
        kind: dialog.kind,
        question: dialog.question,
        ...(dialog.header !== undefined ? { header: dialog.header } : {}),
        // Copy the array: the incoming message is host-owned, and the store must
        // not alias state to something outside it.
        options: [...dialog.options],
        ...(dialog.instructions !== undefined ? { instructions: dialog.instructions } : {}),
        ...(dialog.allowsCustomText ? { allowsCustomText: true } : {}),
        ...(dialog.placeholder !== undefined ? { placeholder: dialog.placeholder } : {}),
        ...(dialog.plainText ? { plainText: true } : {}),
        ...(dialog.expiresAt !== undefined ? { expiresAt: dialog.expiresAt } : {}),
        // An editor's field starts with the text it was given.
        ...(dialog.kind === 'editor' ? { draft: dialog.prefill ?? '' } : {}),
        status: 'open',
        selected: [],
        expanded: false,
        timestamp: Date.now(),
      };
      return { items: [...state.items, card] };
    }),

  reopenQuestionCard: (id: string) =>
    set((state) => ({
      items: state.items.map((item) => {
        if (item.itemKind !== 'question' || item.id !== id) return item;
        // Only a card this surface settled itself: one the host withdrew is
        // closed for good.
        if (item.status !== 'answered' && item.status !== 'dismissed') return item;
        const { answer: _answer, confirmed: _confirmed, ...rest } = item;
        return { ...rest, status: 'open', notSent: true };
      }),
    })),

  toggleQuestionOption: (id: string, index: number) =>
    set((state) => ({
      items: state.items.map((item) => {
        if (item.itemKind !== 'question' || item.id !== id) return item;
        if (item.status !== 'open') return item;
        // Only tick an index the sender actually offered. An out-of-range index
        // would be submitted as a token the sender cannot map back to an option,
        // and rpiv reacts to that by keeping the *entire* reply as free text — so
        // one bad index would silently turn a selection into gibberish.
        if (!item.options.some((o) => o.index === index)) return item;
        const selected = item.selected.includes(index)
          ? item.selected.filter((i) => i !== index)
          : [...item.selected, index].sort((a, b) => a - b);
        return { ...item, selected };
      }),
    })),

  answerQuestionCard: (id: string, value: string) =>
    set((state) => {
      const card = state.items.find(
        (i): i is QuestionCardItem => i.itemKind === 'question' && i.id === id,
      );
      // Guard here, not in the component: pi is blocked on this request and will
      // accept exactly one response, so a second answer must never be queued.
      if (!card || card.status !== 'open') return {};
      return {
        items: state.items.map((item) =>
          item.itemKind === 'question' && item.id === id
            ? { ...item, status: 'answered' as const, answer: value }
            : item,
        ),
        pendingDialogAnswers: [...state.pendingDialogAnswers, { id, value }],
      };
    }),

  answerQuestionConfirm: (id: string, confirmed: boolean) =>
    set((state) => {
      const card = state.items.find(
        (i): i is QuestionCardItem => i.itemKind === 'question' && i.id === id,
      );
      // pi takes exactly one response, so a second answer must never be queued.
      if (!card || card.status !== 'open' || card.kind !== 'confirm') return {};
      return {
        items: state.items.map((item) =>
          item.itemKind === 'question' && item.id === id
            ? { ...item, status: 'answered' as const, confirmed }
            : item,
        ),
        pendingDialogAnswers: [...state.pendingDialogAnswers, { id, confirmed }],
      };
    }),

  submitQuestionSelection: (id: string) =>
    set((state) => {
      const card = state.items.find(
        (i): i is QuestionCardItem => i.itemKind === 'question' && i.id === id,
      );
      if (!card || card.status !== 'open') return {};
      // Bare 1-based indices, comma-separated. Senders require every token to
      // parse as an in-range index and keep the whole reply as free text if any
      // does not, so labels must never appear here. An empty selection sends an
      // empty string, which is the sender's "none of these". Own text goes after
      // the separator, and only on a card whose sender declared it accepts it.
      const value = buildMultiSelectReply(card.selected, card.allowsCustomText ? (card.draft ?? '') : '');
      return {
        items: state.items.map((item) =>
          item.itemKind === 'question' && item.id === id
            ? { ...item, status: 'answered' as const, answer: value }
            : item,
        ),
        pendingDialogAnswers: [...state.pendingDialogAnswers, { id, value }],
      };
    }),

  setQuestionDraft: (id, text) =>
    set((state) => ({
      items: state.items.map((item) => {
        if (item.itemKind !== 'question' || item.id !== id) return item;
        if (item.status !== 'open') return item;
        const hasField =
          item.kind === 'text' ||
          item.kind === 'editor' ||
          (item.kind === 'multiSelect' && item.allowsCustomText === true);
        if (!hasField) return item;
        return { ...item, draft: text };
      }),
    })),

  setQuestionReferenceExpanded: (id, expanded) =>
    set((state) => ({
      items: state.items.map((item) => {
        if (item.itemKind !== 'question' || item.id !== id) return item;
        if (item.status !== 'open' || item.kind !== 'text') return item;
        return { ...item, referenceExpanded: expanded };
      }),
    })),

  submitQuestionText: (id, text) =>
    set((state) => {
      const card = state.items.find(
        (i): i is QuestionCardItem => i.itemKind === 'question' && i.id === id,
      );
      if (!card || card.status !== 'open') return {};
      if (card.kind !== 'text' && card.kind !== 'editor') return {};
      // Whitespace is not an answer to a card drawn from an option list (see
      // the action's doc comment); a plain input and an editor take it.
      if (!acceptsEmptyText(card) && text.trim().length === 0) return {};
      // The host would refuse it, and the card would stay answered here.
      if (text.length > answerLimitOf(card)) return {};
      return {
        items: state.items.map((item) =>
          item.itemKind === 'question' && item.id === id
            ? { ...item, status: 'answered' as const, answer: text }
            : item,
        ),
        pendingDialogAnswers: [...state.pendingDialogAnswers, { id, value: text }],
      };
    }),

  dismissQuestionCard: (id: string) =>
    set((state) => {
      const card = state.items.find(
        (i): i is QuestionCardItem => i.itemKind === 'question' && i.id === id,
      );
      if (!card || card.status !== 'open') return {};
      return {
        items: state.items.map((item) =>
          item.itemKind === 'question' && item.id === id
            ? { ...item, status: 'dismissed' as const }
            : item,
        ),
        pendingDialogAnswers: [...state.pendingDialogAnswers, { id, cancelled: true }],
      };
    }),

  withdrawQuestionCard: (
    id: string,
    reason: UiDialogCancelMessage['reason'],
    answer?: UiDialogAnswerValue,
  ) =>
    set((state) => ({
      // No answer is queued: the host settled the request before telling us, so
      // replying would risk a second response reaching pi.
      items: state.items.map((item) => {
        if (item.itemKind !== 'question' || item.id !== id) return item;
        // A card this surface answered stays its record — unless the host says
        // the answer came second: then what counts is the other surface's.
        const lost = reason === 'alreadyAnswered' && (item.status === 'answered' || item.status === 'dismissed');
        if (item.status !== 'open' && !lost) return item;
        const { answer: _answer, confirmed: _confirmed, notSent: _notSent, ...rest } = item;
        return {
          ...rest,
          status: 'withdrawn' as const,
          withdrawnReason: reason,
          ...(answer ? { outcome: answer } : {}),
        };
      }),
    })),

  setQuestionCardExpanded: (id: string, expanded: boolean) =>
    set((state) => ({
      items: state.items.map((item) =>
        item.itemKind === 'question' && item.id === id ? { ...item, expanded } : item,
      ),
    })),

  flushDialogAnswers: () => set(() => ({ pendingDialogAnswers: [] })),

  setCommands: (commands: PiCommand[]) => set(() => ({ commands, commandsLoaded: true })),

  setModelState: (state: ModelState | null) =>
    set(() => ({
      supportsImages: state?.supportsImages ?? false,
      modelName: state?.modelName ?? null,
    })),

  setChatConfig: (showViewDiffButton: boolean) => set(() => ({ showViewDiffButton })),

  setInstructionFiles: (info: InstructionFilesInfo | null) => set(() => ({ instructionFiles: info })),
  setClaudeMemory: (info: AgentMemoryInfo | null) => set(() => ({ claudeMemory: info })),
  setCodexMemory: (info: AgentMemoryInfo | null) => set(() => ({ codexMemory: info })),

  setSessionStatsSettled: (stats) =>
    set((state) => {
      // Replace any prior summary in place — the footer is always at most
      // one item, the latest. Filtering out + appending is correct because
      // there is at most one summary item at any time, so the cost is small
      // even on long sessions.
      //
      // Structural emptiness check (NOT presentation): a snapshot with no
      // elapsed origin, no positive bucket, and no non-trivial cost has
      // nothing to show (e.g. the very first turn before any model
      // response) and must not APPEND an item that would render null yet
      // still occupy a row in the message list. The $0.01 threshold
      // mirrors the formatter's "hide sub-cent cost" rule on purpose:
      // below it the card would render without its cost segment while
      // this item exists. Deliberately does NOT call the formatter here —
      // display rules (zero-hiding, formats) may change without wanting
      // to add/remove transcript items.
      const t = stats.tokens;
      const hasBuckets = !!t && [
        t.input, t.output, t.cacheRead, t.cacheWrite,
      ].some((v) => typeof v === 'number' && v > 0);
      const hasElapsed = typeof stats.elapsedMs === 'number' || typeof stats.startedAt === 'number';
      const hasCost = typeof stats.totalCost === 'number' && stats.totalCost >= 0.01;
      if (!hasBuckets && !hasElapsed && !hasCost) {
        if (!state.items.some((i) => i.itemKind === 'summary')) return {};
        return { items: state.items.filter((i) => i.itemKind !== 'summary') };
      }
      const next: ChatItem[] = state.items.filter((i) => i.itemKind !== 'summary');
      next.push({
        itemKind: 'summary',
        id: 'summary-final',
        stats,
        timestamp: Date.now(),
      });
      return { items: next };
    }),

  setUiStatus: (key, text) =>
    set((state) => {
      if (text === null) {
        return { uiStatuses: state.uiStatuses.filter((s) => s.key !== key) };
      }
      const exists = state.uiStatuses.some((s) => s.key === key);
      return {
        uiStatuses: exists
          ? state.uiStatuses.map((s) => (s.key === key ? { key, text } : s))
          : [...state.uiStatuses, { key, text }],
      };
    }),

  setUiWidget: (key, lines, placement) =>
    set((state) => {
      if (lines === null) {
        return { uiWidgets: state.uiWidgets.filter((w) => w.key !== key) };
      }
      const exists = state.uiWidgets.some((w) => w.key === key);
      return {
        uiWidgets: exists
          ? state.uiWidgets.map((w) =>
              w.key === key ? { key, lines, placement } : w,
            )
          : [...state.uiWidgets, { key, lines, placement }],
      };
    }),

  setUiTitle: (title) => set(() => ({ uiTitle: title })),

  setUiEditorText: (text) => set(() => ({ uiEditorText: text })),

  resetSession: () =>
    set((state) => ({
      // Carry over extension-scoped state (commands, model capabilities, and
      // the showViewDiffButton setting) — only session-scoped transcript + UI
      // protocol state is cleared. Spreading `state` makes this preservation
      // explicit rather than relying on Zustand's partial-merge default.
      ...state,
      // A live pairing card is not part of the conversation: the code is
      // still valid, and it stays on screen.
      items: state.items.filter(isLivePairingCard),
      // The transcript was replaced: the rows the message list measured are
      // gone.
      transcriptEpoch: state.transcriptEpoch + 1,
      isStreaming: false,
      _currentAssistantId: null,
      // Clear all session-scoped UI state so stale widgets/prefills don't leak into new sessions.
      uiStatuses: [],
      uiWidgets: [],
      uiTitle: null,
      uiEditorText: null,
      toolCardExpanded: {},
      // Open cards belong to the conversation being cleared. The host has already
      // answered pi for each of them (it settles pending dialogs on reset), so
      // nothing is queued here — dropping the queue also discards any answer that
      // had not been posted yet, which is correct: it refers to a dead request.
      pendingDialogAnswers: [],
    })),

  setMessages: (messages: unknown[]) =>
    set((state) => {
      const items: ChatItem[] = [];
      const toolsByCallId = new Map<string, ToolRunItem>();
      for (const msg of messages) {
        if (msg && typeof msg === 'object') {
          appendAgentMessage(items, toolsByCallId, msg as Record<string, unknown>);
        }
      }
      return {
        // A live pairing card is not part of the conversation: it follows the
        // restored transcript, so that a code still on offer is not lost.
        items: [...items, ...state.items.filter(isLivePairingCard)],
        // The transcript was replaced: the rows the message list measured are
        // gone.
        transcriptEpoch: state.transcriptEpoch + 1,
        isStreaming: false,
        _currentAssistantId: null,
        toolCardExpanded: {},
        // A restored transcript has no live questions: any card in the old session
        // was settled by the host before the switch.
        pendingDialogAnswers: [],
        // Preserve UI protocol state across session switches.
      };
    }),

  dispatchEvents: (events) =>
    set((state) => {
      // Mutate a draft copy so we make one `set` call for the whole batch.
      const draft: ChatState = {
        items: [...state.items],
        transcriptEpoch: state.transcriptEpoch,
        isStreaming: state.isStreaming,
        _currentAssistantId: state._currentAssistantId,
        commands: state.commands,
        commandsLoaded: state.commandsLoaded,
        // Carry UI-protocol state through unchanged — dispatchEvents only
        // handles agent render events, never extension_ui_request.
        uiStatuses: state.uiStatuses,
        uiWidgets: state.uiWidgets,
        uiTitle: state.uiTitle,
        uiEditorText: state.uiEditorText,
        supportsImages: state.supportsImages,
        modelName: state.modelName,
        showViewDiffButton: state.showViewDiffButton,
        instructionFiles: state.instructionFiles,
        claudeMemory: state.claudeMemory,
        codexMemory: state.codexMemory,
        toolCardExpanded: state.toolCardExpanded,
        // Carried through untouched: dispatchEvents only folds agent render
        // events, and a question card never arrives that way (the bridge
        // intercepts extension_ui_request before the event stream).
        pendingDialogAnswers: state.pendingDialogAnswers,
      };
      // Deep-clone items array elements that will be mutated so React
      // detects the change correctly.
      const mutatedIds = new Set<string | number>();

      for (const event of events) {
        // Track which items are about to be mutated so we can shallow-clone them.
        _preMutate(draft, event, mutatedIds);
        applyEvent(draft, event);
      }

      return {
        items: draft.items,
        isStreaming: draft.isStreaming,
        _currentAssistantId: draft._currentAssistantId,
      };
    }),
}));

/**
 * Before mutating an item in place, replace it with a shallow clone so
 * React's reference-equality check picks up the change.
 */
function _preMutate(state: ChatState, event: RpcEvent, seen: Set<string | number>): void {
  const needsClone = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const idx = state.items.findIndex(
      (i) => (i.itemKind === 'assistant' || i.itemKind === 'tool') &&
        ((i as AssistantItem).id === id || (i as ToolRunItem).toolCallId === id),
    );
    if (idx !== -1) {
      const item = state.items[idx];
      if (item.itemKind === 'assistant') {
        state.items[idx] = { ...item, blocks: [...item.blocks] };
      } else {
        state.items[idx] = { ...item };
      }
    }
  };

  if (
    event.type === 'message_update' ||
    event.type === 'message_end'
  ) {
    if (state._currentAssistantId) needsClone(state._currentAssistantId);
  } else if (
    event.type === 'tool_execution_update' ||
    event.type === 'tool_execution_end'
  ) {
    needsClone(String(event.toolCallId ?? ''));
  }
}
