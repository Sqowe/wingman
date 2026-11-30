/**
 * Unit tests for UiProtocolBridge (Phase 6).
 *
 * Tests that:
 *  - extension_ui_request events are consumed (not forwarded to the webview).
 *  - Blocking dialogs (select / confirm / input / editor) always receive a
 *    matching extension_ui_response — even on cancellation.
 *  - Fire-and-forget methods (notify / setStatus / setWidget / setTitle /
 *    set_editor_text) forward to VS Code / provider without crashing.
 *  - Unknown extension_ui_request methods are consumed but don't throw.
 *  - Non-UI events are NOT consumed (handleEvent returns false).
 *  - Malformed extension_ui_request events ARE consumed (returns true) but get no response.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── VS Code API mock ─────────────────────────────────────────────────────────
// vi.mock() is hoisted before imports by Vitest's transform, but we use
// vi.hoisted() to create the mock functions so they exist before the factory
// runs.  This makes the hoisting intent explicit and avoids fragile ordering.

const {
  mockCreateQuickPick,
  mockShowQuickPick,
  mockShowWarningMessage,
  mockShowInputBox,
  mockShowInformationMessage,
  mockShowErrorMessage,
  mockOpenTextDocument,
  mockShowTextDocument,
  mockExecuteCommand,
} = vi.hoisted(() => ({
  mockCreateQuickPick: vi.fn<() => unknown>(),
  mockShowQuickPick: vi.fn<(items: string[], opts?: unknown, token?: TokenLike) => Promise<string | undefined>>(),
  mockShowWarningMessage: vi.fn<(msg: string, ...rest: unknown[]) => Promise<string | undefined>>(),
  mockShowInputBox: vi.fn<(opts?: unknown, token?: TokenLike) => Promise<string | undefined>>(),
  mockShowInformationMessage: vi.fn<(msg: string, ...rest: unknown[]) => Promise<string | undefined>>(),
  mockShowErrorMessage: vi.fn<(msg: string, ...rest: unknown[]) => Promise<string | undefined>>(),
  mockOpenTextDocument: vi.fn<(opts?: unknown) => Promise<{ getText: () => string; isClosed: boolean }>>(),
  mockShowTextDocument: vi.fn<(doc: unknown, opts?: unknown) => Promise<{ document: { getText: () => string; isClosed: boolean } }>>(),
  mockExecuteCommand: vi.fn<(cmd: string, ...args: unknown[]) => Promise<unknown>>(),
}));

/** The part of a cancellation token the fakes read. */
interface TokenLike {
  isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): unknown;
}

vi.mock('vscode', async () => ({
  // The shared double mirrors VS Code's: a cancelled token resolves the
  // dialog it was given to `undefined`, as the user's Escape does.
  CancellationTokenSource: (await import('../__mocks__/vscode')).CancellationTokenSource,
  window: {
    createQuickPick: () => mockCreateQuickPick(),
    showQuickPick: (...args: unknown[]) => mockShowQuickPick(...(args as Parameters<typeof mockShowQuickPick>)),
    showWarningMessage: (...args: unknown[]) => mockShowWarningMessage(...(args as Parameters<typeof mockShowWarningMessage>)),
    showInputBox: (...args: unknown[]) => mockShowInputBox(...(args as Parameters<typeof mockShowInputBox>)),
    showInformationMessage: (...args: unknown[]) => mockShowInformationMessage(...(args as Parameters<typeof mockShowInformationMessage>)),
    showErrorMessage: (...args: unknown[]) => mockShowErrorMessage(...(args as Parameters<typeof mockShowErrorMessage>)),
    showTextDocument: (...args: unknown[]) => mockShowTextDocument(...(args as Parameters<typeof mockShowTextDocument>)),
  },
  workspace: {
    openTextDocument: (...args: unknown[]) => mockOpenTextDocument(...(args as Parameters<typeof mockOpenTextDocument>)),
    fs: {
      writeFile: async () => undefined,
      delete: async () => undefined,
    },
  },
  Uri: {
    file: (p: string) => ({ fsPath: p, scheme: 'file', path: p }),
  },
  commands: {
    executeCommand: (...args: unknown[]) => mockExecuteCommand(...(args as Parameters<typeof mockExecuteCommand>)),
  },
  Disposable: class {
    constructor(private fn: () => void) {}
    dispose() { this.fn(); }
  },
  OutputChannel: class {},
}));

import { UiProtocolBridge } from './bridge';
import type { RpcEvent } from '../agent/transport';
import type { UiDialogAnswerValue, UiDialogMessage } from '../shared/messages';
import { MAX_DIALOG_ANSWER_CHARS, MAX_EDITOR_ANSWER_CHARS } from '../shared/limits';
import type {
  DialogAnswerer,
  DialogBroker,
  DialogSettleResult,
  DialogSettlement,
  DialogWithdrawReason,
} from './dialog-broker';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeOutputChannel() {
  return {
    appendLine: vi.fn<(line: string) => void>(),
  } as unknown as import('vscode').OutputChannel;
}

interface MockTransport {
  isRunning: boolean;
  sentRaw: Array<Record<string, unknown>>;
  sendRaw: (payload: Record<string, unknown>) => void;
}

function makeTransport(running = true): MockTransport {
  const t: MockTransport = {
    isRunning: running,
    sentRaw: [],
    sendRaw(payload) {
      // Match production RpcTransport behaviour: throw when not running.
      if (!t.isRunning) {
        throw new Error('RpcTransport: transport is not running');
      }
      t.sentRaw.push(payload);
    },
  };
  return t;
}

/** A place that was taken back, as the provider double records it. */
interface Withdrawal {
  id: string;
  reason: DialogWithdrawReason;
  settled?: DialogSettlement;
}

/**
 * Provider double — the panel's and the phones' side of the broker, as the
 * real provider plays it.
 *
 * `showDialogCard` returns false by default, so a bridge under test falls back
 * to the native dialog unless a test opts into the card path with
 * `provider.acceptCards()`. That keeps the pre-existing quick pick assertions
 * meaningful: they exercise the fallback that ships whenever the webview is not
 * available. Every question is offered to the phones whatever the panel does,
 * and `answerFromPhone` plays a phone's answer.
 */
function makeProvider() {
  let broker: DialogBroker | undefined;
  /** Every card the bridge tried to show in the panel, in order. */
  const posted: UiDialogMessage[] = [];
  /** Every card the bridge offered to the phones, in order. */
  const offered: UiDialogMessage[] = [];
  const panelWithdrawals: Withdrawal[] = [];
  const phoneWithdrawals: Withdrawal[] = [];
  let accepting = false;
  let remote = false;

  const record = (into: Withdrawal[], id: string) => ({
    withdraw: (reason: DialogWithdrawReason, settled?: DialogSettlement) => {
      into.push({ id, reason, ...(settled ? { settled } : {}) });
    },
  });

  /** Settle through the broker — what the real provider does with an answer. */
  const offer = (id: string, answer: UiDialogAnswerValue, by: DialogAnswerer): DialogSettleResult => {
    if (!broker) throw new Error('the bridge never handed over its broker');
    return broker.settle(id, answer, by);
  };
  /** Settle as the panel's card, and insist that it won. */
  const answerAsPanel = (id: string, answer: UiDialogAnswerValue): void => {
    const result = offer(id, answer, { place: 'panel' });
    if (result.status !== 'settled') throw new Error(`no open question for id ${id}: ${result.status}`);
  };

  const provider = {
    postUiStatus: vi.fn<(label: string, value: string | null) => void>(),
    postUiWidget: vi.fn<(id: string, options: string[] | null, value: string) => void>(),
    postUiTitle: vi.fn<(title: string) => void>(),
    postUiSetEditorText: vi.fn<(text: string) => void>(),

    setDialogBroker(b: DialogBroker) {
      broker = b;
    },
    isRemoteRunning: () => remote,
    showDialogCard(card: UiDialogMessage): boolean {
      posted.push(card);
      if (!accepting || !broker) return false; // webview unavailable -> host falls back
      return broker.attach(card.id, 'panel', record(panelWithdrawals, card.id));
    },
    offerDialogToPhones(card: UiDialogMessage): void {
      offered.push(card);
      broker?.attach(card.id, 'phones', record(phoneWithdrawals, card.id));
    },

    /** Behave like a ready webview: cards are shown and await an answer. */
    acceptCards() {
      accepting = true;
    },
    /** Remote Control runs in this window: a phone may answer. */
    startRemote() {
      remote = true;
    },
    /** The cards the bridge tried to show in the panel (whether or not they were shown). */
    postedCards: posted,
    /** The cards the bridge offered to the phones. */
    offeredCards: offered,
    panelWithdrawals,
    phoneWithdrawals,
    /** Answer an open card the way the webview would. */
    answerCard(id: string, value: string) {
      answerAsPanel(id, { value });
    },
    /** Answer an open `confirm` card the way the webview would. */
    confirmCard(id: string, confirmed: boolean) {
      answerAsPanel(id, { confirmed });
    },
    /** Dismiss an open card the way the webview's Dismiss control would. */
    dismissCard(id: string) {
      answerAsPanel(id, { cancelled: true });
    },
    /** A phone answers. */
    answerFromPhone(id: string, answer: UiDialogAnswerValue, deviceId = 'phone-1'): DialogSettleResult {
      return offer(id, answer, { place: 'phone', deviceId });
    },
    /** The session is replaced — what the real provider does on a reset. */
    resetSession(): number {
      return broker?.endAll('sessionReset') ?? 0;
    },
  };
  return provider;
}

function makeRequest(method: string, extra: Record<string, unknown> = {}): RpcEvent {
  return { type: 'extension_ui_request', id: 'test-id-1', method, ...extra } as RpcEvent;
}

// ─── Quick pick fake ──────────────────────────────────────────────────────────
// _handleSelect drives a QuickPick object rather than showQuickPick(), so the
// tests need a stand-in they can steer: highlight a row, accept it, or dismiss.

interface FakePickItem {
  label: string;
  detail?: string;
  value: string;
}

interface FakeQuickPick {
  title?: string;
  placeholder?: string;
  items: FakePickItem[];
  selectedItems: FakePickItem[];
  ignoreFocusOut?: boolean;
  matchOnDetail?: boolean;
  shown: boolean;
  disposed: boolean;
  onDidChangeActive(cb: (items: FakePickItem[]) => void): void;
  onDidAccept(cb: () => void): void;
  onDidHide(cb: () => void): void;
  show(): void;
  hide(): void;
  dispose(): void;
  /** Test driver: move the highlight to the row at `index`. */
  highlight(index: number): void;
  /** Test driver: pick the row at `index` (Enter). */
  accept(index: number): void;
}

function installQuickPickFake(): () => FakeQuickPick {
  let created: FakeQuickPick | undefined;

  mockCreateQuickPick.mockImplementation(() => {
    let onActive: ((items: FakePickItem[]) => void) | undefined;
    let onAccept: (() => void) | undefined;
    let onHide: (() => void) | undefined;

    const pick: FakeQuickPick = {
      items: [],
      selectedItems: [],
      shown: false,
      disposed: false,
      onDidChangeActive(cb) { onActive = cb; },
      onDidAccept(cb) { onAccept = cb; },
      onDidHide(cb) { onHide = cb; },
      show() { this.shown = true; },
      hide() { onHide?.(); },
      dispose() { this.disposed = true; },
      highlight(index) { onActive?.([this.items[index]]); },
      accept(index) {
        this.selectedItems = [this.items[index]];
        onAccept?.();
      },
    };
    created = pick;
    return pick;
  });

  return () => {
    if (created === undefined) throw new Error('createQuickPick was never called');
    return created;
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('UiProtocolBridge', () => {
  let bridge: UiProtocolBridge;
  let transport: MockTransport;
  let provider: ReturnType<typeof makeProvider>;
  let lastQuickPick: () => FakeQuickPick;

  beforeEach(() => {
    vi.clearAllMocks();
    lastQuickPick = installQuickPickFake();
    bridge = new UiProtocolBridge(makeOutputChannel());
    transport = makeTransport();
    provider = makeProvider();
    bridge.setTransport(transport as unknown as import('../agent/transport').AgentTransport);
    bridge.setProvider(provider as unknown as import('../webview/provider').WingmanViewProvider);
  });

  // ── Non-UI events pass through ──────────────────────────────────────────

  it('returns false for non-UI events', () => {
    expect(bridge.handleEvent({ type: 'agent_start' } as RpcEvent)).toBe(false);
    expect(bridge.handleEvent({ type: 'message_update', assistantMessageEvent: {} } as RpcEvent)).toBe(false);
    expect(bridge.handleEvent({ type: 'tool_execution_start', toolCallId: 'x', toolName: 'y', args: {} } as RpcEvent)).toBe(false);
  });

  it('returns false for a response-type event (never a UI request)', () => {
    expect(bridge.handleEvent({ type: 'response', id: 'r1', command: 'prompt', success: true } as RpcEvent)).toBe(false);
  });

  // ── Malformed extension_ui_request ────────────────────────────────────

  it('returns true (consumed) for extension_ui_request missing id -- prevents webview leak', () => {
    expect(bridge.handleEvent({ type: 'extension_ui_request', method: 'select' } as RpcEvent)).toBe(true);
  });

  it('returns true (consumed) for extension_ui_request missing method -- prevents webview leak', () => {
    expect(bridge.handleEvent({ type: 'extension_ui_request', id: 'x' } as RpcEvent)).toBe(true);
  });

  it('does not send a response for malformed requests (no id to echo)', async () => {
    bridge.handleEvent({ type: 'extension_ui_request', method: 'select' } as RpcEvent);
    await Promise.resolve();
    expect(transport.sentRaw.length).toBe(0);
  });

  // ── select ────────────────────────────────────────────────────────────

  it('select: consumed immediately (returns true)', () => {
    expect(bridge.handleEvent(makeRequest('select', { options: ['Allow', 'Block'] }))).toBe(true);
  });

  it('select: sends value response when user picks an option', async () => {
    bridge.handleEvent(makeRequest('select', { options: ['Allow', 'Block'] }));
    lastQuickPick().accept(0);
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      value: 'Allow',
    });
  });

  it('select: sends cancelled response when user dismisses', async () => {
    bridge.handleEvent(makeRequest('select', { options: ['Allow', 'Block'] }));
    lastQuickPick().hide();
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      cancelled: true,
    });
  });

  it('select: disposes the quick pick after it closes', async () => {
    bridge.handleEvent(makeRequest('select', { options: ['Allow', 'Block'] }));
    const pick = lastQuickPick();
    expect(pick.shown).toBe(true);
    pick.accept(1);
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(pick.disposed).toBe(true);
  });

  // ── select: long options ("N. Label — description") ────────────────────
  //
  // These assert the QUICK PICK rendering of a long-option payload. Such a
  // payload now routes to an in-chat question card by default, so each test
  // below forces `quickPick` — this is the surface that still ships whenever the
  // card cannot be shown (no webview, not ready, or the user set
  // `sqoweWingman.dialogStyle` to `quickPick`), and it must keep working.
  // The card routing itself is covered in its own describe block below.
  //
  // Forced per-test rather than with a bare `beforeEach`, which would also
  // silently apply to the confirm / input / editor tests further down.

  it('select: moves an option description onto its own detail line', () => {
    bridge.setDialogStyle('quickPick');
    bridge.handleEvent(makeRequest('select', {
      title: 'How should I handle it?',
      options: [
        '1. Rewrite for aiohttp — Replace the wrong FastAPI stub with real aiohttp patterns.',
        '2. Leave it untouched — Keep the generic stub as-is.',
      ],
    }));
    expect(lastQuickPick().items).toEqual([
      {
        label: '1. Rewrite for aiohttp',
        detail: 'Replace the wrong FastAPI stub with real aiohttp patterns.',
        value: '1. Rewrite for aiohttp — Replace the wrong FastAPI stub with real aiohttp patterns.',
      },
      {
        label: '2. Leave it untouched',
        detail: 'Keep the generic stub as-is.',
        value: '2. Leave it untouched — Keep the generic stub as-is.',
      },
    ]);
  });

  it('select: leaves options without the separator on one line', () => {
    bridge.handleEvent(makeRequest('select', { options: ['Allow', '3. Type something.'] }));
    expect(lastQuickPick().items).toEqual([
      { label: 'Allow', value: 'Allow' },
      { label: '3. Type something.', value: '3. Type something.' },
    ]);
  });

  it('select: leaves the bash-restrictions permission prompt untouched', async () => {
    // Real payload from ~/.pi/agent/extensions/bash-restrictions (index.js:362-364,
    // 410-416): a two-part title and three short choices, one of which contains an
    // ampersand.  None carries the separator, so every option must survive as a
    // plain one-line label and the title must never be rewritten.
    const options = ['Allow once', 'Deny', 'Deny & suggest alternative'];
    bridge.handleEvent(makeRequest('select', {
      title: 'Bash restriction\n\n  rm -rf build',
      options,
      timeout: 30000,
    }));
    const pick = lastQuickPick();
    expect(pick.items).toEqual(options.map((o) => ({ label: o, value: o })));
    // The title goes through as sent.  Moving the command to the placeholder was
    // tried and taken back out: inside the filter box it reads as already-typed
    // text, clips, and disappears as soon as the user types (design doc §8).
    expect(pick.title).toBe('Bash restriction\n\n  rm -rf build');
    expect(pick.placeholder).toBeUndefined();

    pick.highlight(2);
    expect(pick.title).toBe('Bash restriction\n\n  rm -rf build');

    pick.accept(2);
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      value: 'Deny & suggest alternative',
    });
  });

  it('select: splits per option -- a mixed list keeps both kinds', () => {
    bridge.setDialogStyle('quickPick');
    bridge.handleEvent(makeRequest('select', {
      options: ['1. Rewrite — Fix the content.', '2. Type something.'],
    }));
    const items = lastQuickPick().items;
    expect(items[0].detail).toBe('Fix the content.');
    expect(items[1].detail).toBeUndefined();
  });

  it('select: maps the parsed option onto label/detail/value, keeping the "N. " prefix', () => {
    bridge.setDialogStyle('quickPick');
    // Pins the ParsedOption -> OptionPick mapping in toOptionPick().  parseOption()
    // returns both `label` ("1. Rewrite", prefix kept) and `headline` ("Rewrite",
    // prefix stripped); the quick pick must use `label`, because the list number is
    // the user's visual link to a sender that talks in option numbers.  Using
    // `headline` here would silently drop it, which no other test would catch.
    const raw = '1. Rewrite for aiohttp — Replace the wrong FastAPI stub.';
    bridge.handleEvent(makeRequest('select', { options: [raw] }));
    expect(lastQuickPick().items[0]).toEqual({
      label: '1. Rewrite for aiohttp',
      detail: 'Replace the wrong FastAPI stub.',
      value: raw,
    });
  });

  it('select: uses the untrimmed raw as the label when there is no description', () => {
    // A description-less option carries no display split, so `label` must be the
    // raw string rather than a tidied copy -- and `value` must equal it exactly.
    const raw = '  Allow once  ';
    bridge.handleEvent(makeRequest('select', { options: [raw] }));
    expect(lastQuickPick().items[0]).toEqual({ label: raw, value: raw });
  });

  it('select: answers with the original option string, not the split label', async () => {
    bridge.setDialogStyle('quickPick');
    const original = '1. Rewrite for aiohttp — Replace the wrong FastAPI stub.';
    bridge.handleEvent(makeRequest('select', { options: [original, '2. Type something.'] }));
    lastQuickPick().accept(0);
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    // The sending extension parses the leading index out of this string, so it
    // must come back byte-for-byte.
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      value: original,
    });
  });

  it('select: keeps the description in the list, never in the title', () => {
    bridge.setDialogStyle('quickPick');
    // Appending the highlighted option's full description to the title was tried
    // and taken back out: the header then repeated the row right below it, in
    // full above and clipped below (design doc §8).
    bridge.handleEvent(makeRequest('select', {
      title: 'How should I handle it?',
      options: ['1. Rewrite — Replace the stub.', '2. Type something.'],
    }));
    const pick = lastQuickPick();
    expect(pick.title).toBe('How should I handle it?');

    pick.highlight(0);
    expect(pick.title).toBe('How should I handle it?');

    pick.highlight(1);
    expect(pick.title).toBe('How should I handle it?');
  });

  it('select: leaves the title alone when no option has a description', () => {
    bridge.handleEvent(makeRequest('select', { title: 'Allow command?', options: ['Allow', 'Block'] }));
    const pick = lastQuickPick();
    pick.highlight(1);
    expect(pick.title).toBe('Allow command?');
  });

  it('select: falls back to a default title when pi sends none', () => {
    bridge.handleEvent(makeRequest('select', { options: ['Allow', 'Block'] }));
    expect(lastQuickPick().title).toBe('Select an option');
  });

  // ── select: multi-block titles ────────────────────────────────────────

  it('select: leaves a single-block title whole', () => {
    bridge.handleEvent(makeRequest('select', { title: 'Allow command?', options: ['Allow'] }));
    const pick = lastQuickPick();
    expect(pick.title).toBe('Allow command?');
    expect(pick.placeholder).toBeUndefined();
  });

  it('select: leaves a title whole when it has newlines but no blank line', () => {
    bridge.handleEvent(makeRequest('select', { title: 'First line\nSecond line', options: ['Allow'] }));
    expect(lastQuickPick().title).toBe('First line\nSecond line');
  });

  it('select: keeps a multi-block title in the wrapping title, not the placeholder', () => {
    bridge.setDialogStyle('quickPick');
    // rpiv folds option previews into the title (up to 600 chars each) after a
    // blank line.  The title wraps; the placeholder is one line and clips, so
    // nothing is moved out of the title at all.
    const preview = 'x'.repeat(150);
    const title = `Which approach?\n\n--- 1. Rewrite preview ---\n${preview}`;
    bridge.handleEvent(makeRequest('select', { title, options: ['1. Rewrite — Do it.'] }));
    const pick = lastQuickPick();
    expect(pick.title).toBe(title);
    expect(pick.placeholder).toBeUndefined();
  });

  // ── confirm ───────────────────────────────────────────────────────────

  it('confirm: consumed immediately (returns true)', () => {
    mockShowWarningMessage.mockResolvedValue('Yes');
    expect(bridge.handleEvent(makeRequest('confirm', { title: 'Are you sure?' }))).toBe(true);
  });

  it('confirm: sends confirmed:true when user clicks Yes', async () => {
    mockShowWarningMessage.mockResolvedValue('Yes');
    bridge.handleEvent(makeRequest('confirm', { title: 'Clear session?', message: 'All messages lost.' }));
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      confirmed: true,
    });
  });

  it('confirm: maps title → modal primary line and message → detail', async () => {
    mockShowWarningMessage.mockResolvedValue('Yes');
    bridge.handleEvent(makeRequest('confirm', { title: 'Clear session?', message: 'All messages will be lost.' }));
    await vi.waitFor(() => expect(mockShowWarningMessage).toHaveBeenCalled());
    const [primary, opts] = mockShowWarningMessage.mock.calls[0];
    expect(primary).toBe('Clear session?');
    expect(opts).toMatchObject({ modal: true, detail: 'All messages will be lost.' });
  });

  it('confirm: uses the lone message as the primary line when no title is given', async () => {
    mockShowWarningMessage.mockResolvedValue('No');
    bridge.handleEvent(makeRequest('confirm', { message: 'Proceed anyway?' }));
    await vi.waitFor(() => expect(mockShowWarningMessage).toHaveBeenCalled());
    const [primary, opts] = mockShowWarningMessage.mock.calls[0];
    expect(primary).toBe('Proceed anyway?');
    expect((opts as { detail?: string }).detail).toBeUndefined();
  });

  it('confirm: sends confirmed:false when user clicks No', async () => {
    mockShowWarningMessage.mockResolvedValue('No');
    bridge.handleEvent(makeRequest('confirm', { title: 'Clear session?' }));
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      confirmed: false,
    });
  });

  it('confirm: sends cancelled when user dismisses modal', async () => {
    mockShowWarningMessage.mockResolvedValue(undefined);
    bridge.handleEvent(makeRequest('confirm', { title: 'Clear session?' }));
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      cancelled: true,
    });
  });

  // ── input ─────────────────────────────────────────────────────────────

  it('input: sends value response when user types text', async () => {
    mockShowInputBox.mockResolvedValue('my value');
    bridge.handleEvent(makeRequest('input', { title: 'Enter a value', placeholder: 'type...' }));
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      value: 'my value',
    });
  });

  it('input: sends cancelled response when user cancels', async () => {
    mockShowInputBox.mockResolvedValue(undefined);
    bridge.handleEvent(makeRequest('input', { title: 'Enter a value' }));
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      cancelled: true,
    });
  });

  // ── input: multi-block titles ─────────────────────────────────────────

  it('input: keeps a single-block title on the title, with no prompt', async () => {
    mockShowInputBox.mockResolvedValue('x');
    bridge.handleEvent(makeRequest('input', { title: 'Enter a value', placeholder: 'type...' }));
    await vi.waitFor(() => expect(mockShowInputBox).toHaveBeenCalled());
    expect(mockShowInputBox.mock.calls[0][0]).toMatchObject({
      title: 'Enter a value',
      prompt: undefined,
      placeHolder: 'type...',
    });
  });

  it('input: moves everything after the first block to the wrapping prompt', async () => {
    // rpiv's multiple choice: question, option list and instruction in one
    // string (rpc-fallback.ts askMultiSelect).
    mockShowInputBox.mockResolvedValue('1,3');
    const title = [
      '[REST API] Which files should I touch?',
      '',
      '1. Router — Rewrite the routes.',
      '2. Models — Convert the models.',
      '',
      'Enter the numbers of all that apply, comma-separated (e.g. "1,3").',
    ].join('\n');
    bridge.handleEvent(makeRequest('input', { title, placeholder: '1,3' }));
    await vi.waitFor(() => expect(mockShowInputBox).toHaveBeenCalled());

    const opts = mockShowInputBox.mock.calls[0][0] as { title: string; prompt: string; placeHolder: string };
    expect(opts.title).toBe('[REST API] Which files should I touch?');
    expect(opts.prompt).toBe([
      '1. Router — Rewrite the routes.',
      '2. Models — Convert the models.',
      '',
      'Enter the numbers of all that apply, comma-separated (e.g. "1,3").',
    ].join('\n'));
    // The sender's own placeholder stays in the box, where the user types.
    expect(opts.placeHolder).toBe('1,3');
  });

  it('input: splits the free-text follow-up cleanly', async () => {
    // rpiv's "Type something." escape (rpc-fallback.ts askSingleSelect):
    // question, blank line, short instruction.
    mockShowInputBox.mockResolvedValue('my own answer');
    bridge.handleEvent(makeRequest('input', {
      title: '[REST API] How should I handle it?\n\nType your answer:',
    }));
    await vi.waitFor(() => expect(mockShowInputBox).toHaveBeenCalled());
    expect(mockShowInputBox.mock.calls[0][0]).toMatchObject({
      title: '[REST API] How should I handle it?',
      prompt: 'Type your answer:',
    });
  });

  it('input: leaves a title with no blank line alone', async () => {
    mockShowInputBox.mockResolvedValue('x');
    bridge.handleEvent(makeRequest('input', { title: 'First line\nSecond line' }));
    await vi.waitFor(() => expect(mockShowInputBox).toHaveBeenCalled());
    expect(mockShowInputBox.mock.calls[0][0]).toMatchObject({
      title: 'First line\nSecond line',
      prompt: undefined,
    });
  });

  it('input: survives a request with no title at all', async () => {
    mockShowInputBox.mockResolvedValue('x');
    bridge.handleEvent(makeRequest('input', { placeholder: 'type...' }));
    await vi.waitFor(() => expect(mockShowInputBox).toHaveBeenCalled());
    expect(mockShowInputBox.mock.calls[0][0]).toMatchObject({
      title: undefined,
      prompt: undefined,
      placeHolder: 'type...',
    });
  });

  // ── editor ────────────────────────────────────────────────────────────

  it('editor: sends value response on Submit', async () => {
    const fakeDoc = { getText: () => 'edited content\nline 2', isClosed: false, isDirty: false };
    const fakeEditor = { document: fakeDoc };
    mockOpenTextDocument.mockResolvedValue(fakeDoc);
    mockShowTextDocument.mockResolvedValue(fakeEditor);
    mockShowQuickPick.mockResolvedValue('Submit');
    mockExecuteCommand.mockResolvedValue(undefined);

    bridge.handleEvent(makeRequest('editor', { title: 'Edit text', prefill: 'Line 1\nLine 2' }));
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      value: 'edited content\nline 2',
    });
  });

  it('editor: sends cancelled response on Cancel', async () => {
    const fakeDoc = { getText: () => '', isClosed: false, isDirty: false };
    const fakeEditor = { document: fakeDoc };
    mockOpenTextDocument.mockResolvedValue(fakeDoc);
    mockShowTextDocument.mockResolvedValue(fakeEditor);
    mockShowQuickPick.mockResolvedValue('Cancel');
    mockExecuteCommand.mockResolvedValue(undefined);

    bridge.handleEvent(makeRequest('editor', { title: 'Edit text' }));
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      cancelled: true,
    });
  });

  it('editor: reverts a dirty temp doc before closing so no save prompt fires', async () => {
    // A file-backed temp doc with unsaved edits must be reverted to a clean
    // state, otherwise closeActiveEditor would pop a "Save changes?" dialog.
    const fakeDoc = { getText: () => 'edited', isClosed: false, isDirty: true };
    const fakeEditor = { document: fakeDoc };
    mockOpenTextDocument.mockResolvedValue(fakeDoc);
    mockShowTextDocument.mockResolvedValue(fakeEditor);
    mockShowQuickPick.mockResolvedValue('Submit');
    mockExecuteCommand.mockResolvedValue(undefined);

    bridge.handleEvent(makeRequest('editor', { title: 'Edit text' }));
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));

    const commands = mockExecuteCommand.mock.calls.map((c) => c[0]);
    const revertIdx = commands.indexOf('workbench.action.revertActiveEditor');
    const closeIdx = commands.indexOf('workbench.action.closeActiveEditor');
    expect(revertIdx).toBeGreaterThanOrEqual(0); // revert was issued
    expect(closeIdx).toBeGreaterThanOrEqual(0); // close was issued
    expect(revertIdx).toBeLessThan(closeIdx); // revert happened before close
  });

  it('editor: does not revert a clean temp doc (nothing to discard)', async () => {
    const fakeDoc = { getText: () => '', isClosed: false, isDirty: false };
    const fakeEditor = { document: fakeDoc };
    mockOpenTextDocument.mockResolvedValue(fakeDoc);
    mockShowTextDocument.mockResolvedValue(fakeEditor);
    mockShowQuickPick.mockResolvedValue('Cancel');
    mockExecuteCommand.mockResolvedValue(undefined);

    bridge.handleEvent(makeRequest('editor', { title: 'Edit text' }));
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));

    const commands = mockExecuteCommand.mock.calls.map((c) => c[0]);
    expect(commands).not.toContain('workbench.action.revertActiveEditor');
    expect(commands).toContain('workbench.action.closeActiveEditor');
  });

  // ── notify ────────────────────────────────────────────────────────────

  it('notify: consumed without sending a response', async () => {
    mockShowInformationMessage.mockResolvedValue(undefined);
    const consumed = bridge.handleEvent(makeRequest('notify', { message: 'Hello', notifyType: 'info' }));
    expect(consumed).toBe(true);
    await Promise.resolve(); // drain microtasks
    expect(transport.sentRaw.length).toBe(0);
    expect(mockShowInformationMessage).toHaveBeenCalledWith('Hello');
  });

  it('notify: uses showWarningMessage for notifyType warning', () => {
    bridge.handleEvent(makeRequest('notify', { message: 'Watch out', notifyType: 'warning' }));
    expect(mockShowWarningMessage).toHaveBeenCalledWith('Watch out');
  });

  it('notify: uses showErrorMessage for notifyType error', () => {
    bridge.handleEvent(makeRequest('notify', { message: 'Oops', notifyType: 'error' }));
    expect(mockShowErrorMessage).toHaveBeenCalledWith('Oops');
  });

  // ── setStatus ─────────────────────────────────────────────────────────

  it('setStatus: forwards to provider and returns true', () => {
    const consumed = bridge.handleEvent(
      makeRequest('setStatus', { statusKey: 'my-ext', statusText: 'Turn 3' }),
    );
    expect(consumed).toBe(true);
    expect(provider.postUiStatus).toHaveBeenCalledWith('my-ext', 'Turn 3');
    expect(transport.sentRaw.length).toBe(0);
  });

  it('setStatus: forwards null text to clear the entry', () => {
    bridge.handleEvent(makeRequest('setStatus', { statusKey: 'my-ext' }));
    expect(provider.postUiStatus).toHaveBeenCalledWith('my-ext', null);
  });

  // ── setWidget ─────────────────────────────────────────────────────────

  it('setWidget: forwards to provider with lines and placement', () => {
    bridge.handleEvent(
      makeRequest('setWidget', {
        widgetKey: 'wk',
        widgetLines: ['line 1', 'line 2'],
        widgetPlacement: 'belowEditor',
      }),
    );
    expect(provider.postUiWidget).toHaveBeenCalledWith('wk', ['line 1', 'line 2'], 'belowEditor');
  });

  it('setWidget: forwards null lines to clear the widget', () => {
    bridge.handleEvent(makeRequest('setWidget', { widgetKey: 'wk' }));
    expect(provider.postUiWidget).toHaveBeenCalledWith('wk', null, 'aboveEditor');
  });

  // ── setTitle ──────────────────────────────────────────────────────────

  it('setTitle: forwards to provider', () => {
    bridge.handleEvent(makeRequest('setTitle', { title: 'pi — my project' }));
    expect(provider.postUiTitle).toHaveBeenCalledWith('pi — my project');
    expect(transport.sentRaw.length).toBe(0);
  });

  // ── set_editor_text ───────────────────────────────────────────────────

  it('set_editor_text: forwards to provider', () => {
    bridge.handleEvent(makeRequest('set_editor_text', { text: 'prefilled text' }));
    expect(provider.postUiSetEditorText).toHaveBeenCalledWith('prefilled text');
    expect(transport.sentRaw.length).toBe(0);
  });

  // ── Unknown method ────────────────────────────────────────────────────

  it('unknown method: consumed (returns true) and sends cancelled to prevent pi deadlock', async () => {
    const consumed = bridge.handleEvent(makeRequest('nonexistent_method'));
    expect(consumed).toBe(true);
    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      cancelled: true,
    });
  });

  // ── Transport not running ─────────────────────────────────────────────

  it('does not crash when transport is not running at response time', async () => {
    transport.isRunning = false;
    bridge.handleEvent(makeRequest('select', { options: ['Allow'] }));
    lastQuickPick().accept(0);
    await vi.waitFor(() =>
      (bridge as unknown as { _outputChannel: { appendLine: ReturnType<typeof vi.fn> } })
        ._outputChannel.appendLine.mock.calls.length > 0,
    );
    // Transport not running: sendRaw throws, bridge catches it. No response recorded.
    expect(transport.sentRaw.length).toBe(0);
  });

  it('logs and does not crash when sendRaw throws even with running transport', async () => {
    // Force sendRaw to throw despite isRunning=true (simulates proc missing).
    transport.sendRaw = () => { throw new Error('stdin write error'); };
    bridge.handleEvent(makeRequest('select', { options: ['Allow'] }));
    lastQuickPick().accept(0);
    const outputChannel = (bridge as unknown as { _outputChannel: { appendLine: ReturnType<typeof vi.fn> } })
      ._outputChannel;
    // Wait specifically for the 'sendResponse failed' log line (not just any log).
    await vi.waitFor(() => {
      const logged = outputChannel.appendLine.mock.calls.some(
        (call: string[]) => call[0].includes('sendResponse failed'),
      );
      if (!logged) throw new Error('not yet logged');
    });
    const logged = outputChannel.appendLine.mock.calls.some(
      (call: string[]) => call[0].includes('sendResponse failed'),
    );
    expect(logged).toBe(true);
  });

  // ── Timeout suppression ──────────────────────────────────────────────

  it('suppresses a late response when the request timeout has already fired', async () => {
    vi.useFakeTimers();
    // Simulate a select with a 100ms timeout.
    // The user responds *after* the timer fires.
    bridge.handleEvent(makeRequest('select', { options: ['Allow'], timeout: 100 }));
    const pick = lastQuickPick();

    // Advance past the timeout — request id is now marked as expired.
    vi.advanceTimersByTime(150);
    vi.clearAllTimers();
    vi.useRealTimers();

    // Now the user picks an option — response must be suppressed.
    pick.accept(0);
    await Promise.resolve(); // drain microtask
    await new Promise((r) => setTimeout(r, 0));

    expect(transport.sentRaw.length).toBe(0);
  });

  it('allows a response when the user responds before the timeout fires', async () => {
    vi.useFakeTimers();

    bridge.handleEvent(makeRequest('select', { options: ['Allow'], timeout: 5000 }));
    lastQuickPick().accept(0);

    // Advance time but NOT past the timeout — user responds before deadline.
    vi.advanceTimersByTime(10);
    vi.clearAllTimers();
    vi.useRealTimers();

    await vi.waitFor(() => expect(transport.sentRaw.length).toBe(1));
    expect(transport.sentRaw[0]).toMatchObject({ value: 'Allow' });
  });

  // ── dispose ───────────────────────────────────────────────────────────

  it('does not send response after dispose', async () => {
    bridge.handleEvent(makeRequest('select', { options: ['Allow'] }));
    bridge.dispose();
    // The dialog was still open when the bridge went away.
    lastQuickPick().accept(0);
    // Let the async handler finish — it should see _disposed = true.
    await new Promise((r) => setTimeout(r, 0));
    expect(transport.sentRaw.length).toBe(0);
  });
});

// ─── Reserved setStatus key (wingman:instructionFiles) ─────────────────────────────

describe('UiProtocolBridge — reserved setStatus key (wingman:instructionFiles)', () => {
  function makeSetStatusEvent(statusKey: string, statusText?: string) {
    return {
      type: 'extension_ui_request',
      id: 'r1',
      method: 'setStatus',
      statusKey,
      statusText,
    };
  }

  it('routes the reserved key to the callback instead of postUiStatus', () => {
    const received: Array<unknown> = [];
    const bridge2 = new UiProtocolBridge(
      { appendLine: () => {} } as unknown as import('vscode').OutputChannel,
      (info) => received.push(info),
    );
    const provider = { postUiStatus: vi.fn() };
    bridge2.setProvider(provider as never);
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:instructionFiles',
      JSON.stringify({ files: [{ path: '/a/AGENTS.md', scope: 'global', role: 'context' }] }),
    ) as never);
    expect(provider.postUiStatus).not.toHaveBeenCalled();
    expect(received).toHaveLength(1);
    expect((received[0] as { files: unknown[] }).files).toHaveLength(1);
    bridge2.dispose();
  });

  it('calls callback with null for malformed JSON on the reserved key', () => {
    const received: Array<unknown> = [];
    const bridge2 = new UiProtocolBridge(
      { appendLine: () => {} } as unknown as import('vscode').OutputChannel,
      (info) => received.push(info),
    );
    bridge2.handleEvent(makeSetStatusEvent('wingman:instructionFiles', 'NOT JSON') as never);
    expect(received).toHaveLength(1);
    expect(received[0]).toBeNull();
    bridge2.dispose();
  });

  it('calls callback with null for unsupported payload', () => {
    const received: Array<unknown> = [];
    const bridge2 = new UiProtocolBridge(
      { appendLine: () => {} } as unknown as import('vscode').OutputChannel,
      (info) => received.push(info),
    );
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:instructionFiles',
      JSON.stringify({ unsupported: true }),
    ) as never);
    expect(received).toHaveLength(1);
    expect(received[0]).toBeNull();
    bridge2.dispose();
  });

  it('calls callback with null for error payload', () => {
    const received: Array<unknown> = [];
    const bridge2 = new UiProtocolBridge(
      { appendLine: () => {} } as unknown as import('vscode').OutputChannel,
      (info) => received.push(info),
    );
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:instructionFiles',
      JSON.stringify({ error: 'something went wrong' }),
    ) as never);
    expect(received[0]).toBeNull();
    bridge2.dispose();
  });

  it('routes every other statusKey through postUiStatus unaffected', () => {
    const received: Array<unknown> = [];
    const bridge2 = new UiProtocolBridge(
      { appendLine: () => {} } as unknown as import('vscode').OutputChannel,
      (info) => received.push(info),
    );
    const provider = { postUiStatus: vi.fn() };
    bridge2.setProvider(provider as never);
    bridge2.handleEvent(makeSetStatusEvent('some-other-key', 'hello') as never);
    expect(provider.postUiStatus).toHaveBeenCalledWith('some-other-key', 'hello');
    expect(received).toHaveLength(0);
    bridge2.dispose();
  });
});

// ─── Reserved setStatus key (wingman:claudeMemory) ───────────────────────────

describe('UiProtocolBridge — reserved setStatus key (wingman:claudeMemory)', () => {
  function makeSetStatusEvent(statusKey: string, statusText?: string) {
    return {
      type: 'extension_ui_request',
      id: 'm1',
      method: 'setStatus',
      statusKey,
      statusText,
    };
  }

  function makeBridge(onMemory: (info: unknown) => void) {
    return new UiProtocolBridge(
      { appendLine: () => {} } as unknown as import('vscode').OutputChannel,
      undefined,
      onMemory as never,
    );
  }

  it('routes the reserved key to the memory callback instead of postUiStatus', () => {
    const received: Array<unknown> = [];
    const bridge2 = makeBridge((info) => received.push(info));
    const provider = { postUiStatus: vi.fn() };
    bridge2.setProvider(provider as never);
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:claudeMemory',
      JSON.stringify({
        dir: '/home/u/.claude/projects/x/memory',
        count: 2,
        files: [
          { path: '/home/u/.claude/projects/x/memory/a.md', title: 'Alpha' },
          { path: '/home/u/.claude/projects/x/memory/b.md', title: 'Beta' },
        ],
      }),
    ) as never);
    expect(provider.postUiStatus).not.toHaveBeenCalled();
    expect(received).toHaveLength(1);
    const info = received[0] as { dir: string; count: number; files: unknown[] };
    expect(info.dir).toBe('/home/u/.claude/projects/x/memory');
    expect(info.count).toBe(2);
    expect(info.files).toHaveLength(2);
    bridge2.dispose();
  });

  it('drops malformed/out-of-dir file entries but keeps the reported total count', () => {
    const received: Array<unknown> = [];
    const bridge2 = makeBridge((info) => received.push(info));
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:claudeMemory',
      JSON.stringify({
        dir: '/mem',
        count: 3,
        files: [
          { path: '/mem/a.md', title: 'A' },
          { path: '/mem/b.md' }, // missing title
          { title: 'no path' }, // missing path
        ],
      }),
    ) as never);
    const info = received[0] as { count: number; files: unknown[] };
    // Only one entry is well-formed, but count reflects the true total (3).
    expect(info.files).toHaveLength(1);
    expect(info.count).toBe(3);
    bridge2.dispose();
  });

  it('drops entries whose path escapes the reported dir', () => {
    const received: Array<unknown> = [];
    const bridge2 = makeBridge((info) => received.push(info));
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:claudeMemory',
      JSON.stringify({
        dir: '/mem',
        count: 2,
        files: [
          { path: '/mem/a.md', title: 'A' },
          { path: '/etc/passwd', title: 'Escape' },
          { path: 'relative/b.md', title: 'Relative' },
        ],
      }),
    ) as never);
    const info = received[0] as { files: Array<{ path: string }> };
    expect(info.files).toHaveLength(1);
    expect(info.files[0].path).toBe('/mem/a.md');
    bridge2.dispose();
  });

  it('calls callback with null when dir is not absolute', () => {
    const received: Array<unknown> = [];
    const bridge2 = makeBridge((info) => received.push(info));
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:claudeMemory',
      JSON.stringify({ dir: 'relative/mem', count: 0, files: [] }),
    ) as never);
    expect(received[0]).toBeNull();
    bridge2.dispose();
  });

  it('clamps a negative/non-integer count to a safe value', () => {
    const received: Array<unknown> = [];
    const bridge2 = makeBridge((info) => received.push(info));
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:claudeMemory',
      JSON.stringify({
        dir: '/mem',
        count: -5,
        files: [{ path: '/mem/a.md', title: 'A' }],
      }),
    ) as never);
    const info = received[0] as { count: number };
    // Negative clamped, and never below the number of kept entries.
    expect(info.count).toBe(1);
    bridge2.dispose();
  });

  it('calls callback with null for malformed JSON', () => {
    const received: Array<unknown> = [];
    const bridge2 = makeBridge((info) => received.push(info));
    bridge2.handleEvent(makeSetStatusEvent('wingman:claudeMemory', 'NOT JSON') as never);
    expect(received).toHaveLength(1);
    expect(received[0]).toBeNull();
    bridge2.dispose();
  });

  it('calls callback with null when dir is missing', () => {
    const received: Array<unknown> = [];
    const bridge2 = makeBridge((info) => received.push(info));
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:claudeMemory',
      JSON.stringify({ count: 0, files: [] }),
    ) as never);
    expect(received[0]).toBeNull();
    bridge2.dispose();
  });

  it('does not intercept the memory key when no callback is provided', () => {
    const bridge2 = new UiProtocolBridge(
      { appendLine: () => {} } as unknown as import('vscode').OutputChannel,
    );
    const provider = { postUiStatus: vi.fn() };
    bridge2.setProvider(provider as never);
    // No memory callback wired: the reserved key is swallowed (returns), and must
    // NOT leak to the generic status strip.
    bridge2.handleEvent(makeSetStatusEvent('wingman:claudeMemory', '{"dir":"/m","files":[]}') as never);
    expect(provider.postUiStatus).not.toHaveBeenCalled();
    bridge2.dispose();
  });

  it('routes every other statusKey through postUiStatus unaffected', () => {
    const received: Array<unknown> = [];
    const bridge2 = makeBridge((info) => received.push(info));
    const provider = { postUiStatus: vi.fn() };
    bridge2.setProvider(provider as never);
    bridge2.handleEvent(makeSetStatusEvent('some-other-key', 'hi') as never);
    expect(provider.postUiStatus).toHaveBeenCalledWith('some-other-key', 'hi');
    expect(received).toHaveLength(0);
    bridge2.dispose();
  });
});

// ─── Reserved setStatus key (wingman:codexMemory) ────────────────────────────

describe('UiProtocolBridge — reserved setStatus key (wingman:codexMemory)', () => {
  function makeSetStatusEvent(statusKey: string, statusText?: string) {
    return {
      type: 'extension_ui_request',
      id: 'm1',
      method: 'setStatus',
      statusKey,
      statusText,
    };
  }

  function makeBridge(onMemory: (info: unknown) => void) {
    return new UiProtocolBridge(
      { appendLine: () => {} } as unknown as import('vscode').OutputChannel,
      undefined,
      undefined,
      onMemory as never,
    );
  }

  it('routes the reserved key to the codex memory callback instead of postUiStatus', () => {
    const received: Array<unknown> = [];
    const bridge2 = makeBridge((info) => received.push(info));
    const provider = { postUiStatus: vi.fn() };
    bridge2.setProvider(provider as never);
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:codexMemory',
      JSON.stringify({
        dir: '/home/u/.codex/memories_v2',
        count: 2,
        files: [
          { path: '/home/u/.codex/memories_v2/memory_summary.md', title: 'memory_summary.md' },
          { path: '/home/u/.codex/memories_v2/MEMORY.md', title: 'MEMORY.md' },
        ],
      }),
    ) as never);
    expect(provider.postUiStatus).not.toHaveBeenCalled();
    expect(received).toHaveLength(1);
    const info = received[0] as { dir: string; count: number; files: unknown[] };
    expect(info.dir).toBe('/home/u/.codex/memories_v2');
    expect(info.count).toBe(2);
    expect(info.files).toHaveLength(2);
    bridge2.dispose();
  });

  it('keeps routing claudeMemory to its own callback while codexMemory goes to the codex callback', () => {
    const claude: Array<unknown> = [];
    const codex: Array<unknown> = [];
    const bridge2 = new UiProtocolBridge(
      { appendLine: () => {} } as unknown as import('vscode').OutputChannel,
      undefined,
      (info) => claude.push(info),
      (info) => codex.push(info),
    );
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:claudeMemory',
      JSON.stringify({ dir: '/mem/claude', count: 1, files: [{ path: '/mem/claude/a.md', title: 'A' }] }),
    ) as never);
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:codexMemory',
      JSON.stringify({ dir: '/mem/codex', count: 1, files: [{ path: '/mem/codex/b.md', title: 'B' }] }),
    ) as never);
    expect(claude).toHaveLength(1);
    expect(codex).toHaveLength(1);
    expect((claude[0] as { dir: string }).dir).toBe('/mem/claude');
    expect((codex[0] as { dir: string }).dir).toBe('/mem/codex');
    bridge2.dispose();
  });

  it('validates the payload with the same contract as claudeMemory (null on malformed)', () => {
    const received: Array<unknown> = [];
    const bridge2 = makeBridge((info) => received.push(info));
    // dir missing -> null
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:codexMemory',
      JSON.stringify({ count: 0, files: [] }),
    ) as never);
    // malformed JSON -> null
    bridge2.handleEvent(makeSetStatusEvent('wingman:codexMemory', 'NOT JSON') as never);
    // out-of-dir entry dropped, count kept
    bridge2.handleEvent(makeSetStatusEvent(
      'wingman:codexMemory',
      JSON.stringify({
        dir: '/mem',
        count: 2,
        files: [
          { path: '/mem/a.md', title: 'A' },
          { path: '/etc/passwd', title: 'Escape' },
        ],
      }),
    ) as never);
    expect(received[0]).toBeNull();
    expect(received[1]).toBeNull();
    const info = received[2] as { count: number; files: unknown[] };
    expect(info.files).toHaveLength(1);
    expect(info.count).toBe(2);
    bridge2.dispose();
  });

  it('swallows the reserved codex key when no callback is provided', () => {
    const bridge2 = new UiProtocolBridge(
      { appendLine: () => {} } as unknown as import('vscode').OutputChannel,
    );
    const provider = { postUiStatus: vi.fn() };
    bridge2.setProvider(provider as never);
    bridge2.handleEvent(makeSetStatusEvent('wingman:codexMemory', '{"dir":"/m","files":[]}') as never);
    expect(provider.postUiStatus).not.toHaveBeenCalled();
    bridge2.dispose();
  });
});

// ─── In-chat question cards ─────────────────────────────────────────────────────
//
// Routing a blocking dialog to the webview instead of a native widget
// (docs/design/in-chat-question-cards.md). The contract that matters most is
// the one pi enforces: exactly one extension_ui_response per request, on every
// path — answer, dismissal, fallback, timeout, reset, dispose.

describe('UiProtocolBridge — question cards', () => {
  let bridge: UiProtocolBridge;
  let transport: ReturnType<typeof makeTransport>;
  let provider: ReturnType<typeof makeProvider>;
  let lastQuickPick: () => FakeQuickPick;

  /** rpiv's single-choice payload: descriptions flattened in, plus the sentinel. */
  const LONG_OPTIONS = [
    '1. Keep the stub — Leave it untouched and document the mismatch.',
    '2. Rewrite for aiohttp — Replace the FastAPI stub with real aiohttp patterns.',
    '3. Type something.',
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    lastQuickPick = installQuickPickFake();
    bridge = new UiProtocolBridge(makeOutputChannel());
    transport = makeTransport();
    provider = makeProvider();
    bridge.setTransport(transport as unknown as import('../agent/transport').AgentTransport);
    bridge.setProvider(provider as unknown as import('../webview/provider').WingmanViewProvider);
  });

  // ── Routing per signal (design doc §4) ──────────────────────────────────

  it('routes a select whose options carry the separator to a card', async () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('select', {
      title: '[REST API file] How should I handle it?',
      options: LONG_OPTIONS,
    }));

    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));
    const card = provider.postedCards[0];
    expect(card.kind).toBe('select');
    expect(card.header).toBe('REST API file');
    expect(card.question).toBe('How should I handle it?');
    expect(card.options.map((o) => o.raw)).toEqual(LONG_OPTIONS);
    // No native widget was opened.
    expect(mockCreateQuickPick).not.toHaveBeenCalled();
  });

  it('routes a select whose option exceeds the quick pick row width', async () => {
    provider.acceptCards();
    // No separator anywhere — the length signal alone must carry it.
    const long = `1. ${'x'.repeat(120)}`;
    bridge.handleEvent(makeRequest('select', { options: [long, '2. Short'] }));

    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));
    expect(mockCreateQuickPick).not.toHaveBeenCalled();
  });

  it('keeps the bash-restrictions prompt on the quick pick', () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('select', {
      title: 'Bash restriction\n\n  rm -rf build',
      options: ['Allow once', 'Deny', 'Deny & suggest alternative'],
    }));
    // The product's most frequent dialog stays native — a card would make it slower.
    expect(provider.postedCards).toHaveLength(0);
    expect(lastQuickPick().shown).toBe(true);
  });

  it('lifts option previews out of the title and onto their option', async () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('select', {
      title: [
        'How should I handle it?',
        '',
        '--- 2. Rewrite for aiohttp preview ---',
        'async def handler(request):',
        '    return web.json_response({})',
      ].join('\n'),
      options: LONG_OPTIONS,
    }));

    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));
    const card = provider.postedCards[0];
    // The preview is the only place pi can carry it — it must not stay in the question.
    expect(card.question).toBe('How should I handle it?');
    expect(card.options[1].preview).toBe(
      'async def handler(request):\n    return web.json_response({})',
    );
    expect(card.options[0].preview).toBeUndefined();
  });

  // ── The answer goes back byte-for-byte (design doc §1) ───────────────────

  it('answers with the option string exactly as pi sent it', async () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('select', { options: LONG_OPTIONS }));
    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));

    provider.answerCard('test-id-1', LONG_OPTIONS[1]);

    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      value: '2. Rewrite for aiohttp — Replace the FastAPI stub with real aiohttp patterns.',
    });
  });

  it('sends cancelled when the card is dismissed', async () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('select', { options: LONG_OPTIONS }));
    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));

    provider.dismissCard('test-id-1');

    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      cancelled: true,
    });
  });

  // ── Fallback when the card cannot be shown (design doc §3) ───────────────

  it('falls back to the quick pick when the webview is unavailable', async () => {
    // provider.acceptCards() NOT called: showDialogCard returns false.
    bridge.handleEvent(makeRequest('select', { options: LONG_OPTIONS }));

    // It tried the card first, then opened the native widget.
    expect(provider.postedCards).toHaveLength(1);
    await vi.waitFor(() => expect(mockCreateQuickPick).toHaveBeenCalled());
    const pick = lastQuickPick();
    expect(pick.shown).toBe(true);

    pick.accept(1);
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    // Still verbatim through the fallback path.
    expect(transport.sentRaw[0]).toMatchObject({ value: LONG_OPTIONS[1] });
  });

  it('falls back when showDialogCard throws', async () => {
    // An older or partially-initialised provider must not strand pi.
    const throwing = {
      showDialogCard: () => { throw new Error('provider exploded'); },
    };
    bridge.setProvider(throwing as never);
    bridge.handleEvent(makeRequest('select', { options: LONG_OPTIONS }));

    await vi.waitFor(() => expect(mockCreateQuickPick).toHaveBeenCalled());
    const pick = lastQuickPick();
    expect(pick.shown).toBe(true);
    pick.accept(0);
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
  });

  // ── The dialogStyle setting (design doc §4) ──────────────────────────────

  it('quickPick style never routes to a card', () => {
    provider.acceptCards();
    bridge.setDialogStyle('quickPick');
    bridge.handleEvent(makeRequest('select', { options: LONG_OPTIONS }));
    expect(provider.postedCards).toHaveLength(0);
    expect(lastQuickPick().shown).toBe(true);
  });

  it('chat style routes even a short prompt to a card', async () => {
    provider.acceptCards();
    bridge.setDialogStyle('chat');
    bridge.handleEvent(makeRequest('select', { options: ['Allow once', 'Deny'] }));

    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));
    expect(mockCreateQuickPick).not.toHaveBeenCalled();
  });

  // ── Multiple choice arrives as `input`, not `select` (design doc §8) ─────

  it('routes a multiple-choice input title to a checkbox card', async () => {
    provider.acceptCards();
    const title = [
      '[REST API] Which files should I touch?',
      '',
      '1. Router — Rewrite the routes.',
      '2. Models — Convert the models.',
      '3. Tests — Update the fixtures.',
      '',
      'Enter the numbers of all that apply, comma-separated (e.g. "1,3").',
    ].join('\n');
    bridge.handleEvent(makeRequest('input', { title, placeholder: '1,3' }));

    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));
    const card = provider.postedCards[0];
    expect(card.kind).toBe('multiSelect');
    expect(card.header).toBe('REST API');
    expect(card.question).toBe('Which files should I touch?');
    expect(card.options.map((o) => o.index)).toEqual([1, 2, 3]);
    expect(card.instructions).toContain('comma-separated');
    // A placeholder of bare indices (rpiv 2.2.0) does not promise own text.
    expect(card.allowsCustomText).toBeUndefined();
    expect(mockShowInputBox).not.toHaveBeenCalled();
  });

  it('offers own text when the placeholder declares it, without the typing instructions', async () => {
    provider.acceptCards();
    const title = [
      'Which files should I touch?',
      '',
      '1. Router — Rewrite the routes.',
      '2. Models — Convert the models.',
      '',
      'Enter the numbers of all that apply, comma-separated (e.g. "1,3"). Add "; custom answer" to include your own text, or type only custom text.',
    ].join('\n');
    // rpiv's `MULTI_SELECT_PLACEHOLDER`.
    bridge.handleEvent(makeRequest('input', { title, placeholder: '1,3; custom answer' }));

    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));
    const card = provider.postedCards[0];
    expect(card.kind).toBe('multiSelect');
    expect(card.allowsCustomText).toBe(true);
    // "Type the numbers" next to checkboxes and a text field invites typing
    // "1,3" into the field, so it is left out.
    expect(card.instructions).toBeUndefined();
  });

  it('never offers own text on a free-text card', async () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('input', {
      title: 'Which files?\n\n1. Router — Rewrite.\n2. Models — Convert.\n\nType your answer:',
      placeholder: '',
    }));

    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));
    expect(provider.postedCards[0].kind).toBe('text');
    expect(provider.postedCards[0].allowsCustomText).toBeUndefined();
    expect(provider.postedCards[0].instructions).toBe('Type your answer:');
  });

  it('sends ticks and own text the way the sender parses them', async () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('input', {
      title: 'Which files?\n\n1. Router — Rewrite.\n2. Models — Convert.\n\nEnter numbers.',
      placeholder: '1,3; custom answer',
    }));
    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));

    provider.answerCard('test-id-1', '2; and the fixtures');

    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      value: '2; and the fixtures',
    });
  });

  it('sends the indices a multi-select card collected', async () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('input', {
      title: 'Which files?\n\n1. Router — Rewrite.\n2. Models — Convert.\n\nEnter numbers.',
      placeholder: '1,3',
    }));
    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));

    provider.answerCard('test-id-1', '1,2');

    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    // Bare indices: rpiv keeps the whole reply as free text if any token is not one.
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      value: '1,2',
    });
  });

  it('routes a multiple choice with short options too', async () => {
    // The multiple-choice title format is the signal by itself: no quick input
    // surface honours a line break, so even short options collapse into one run
    // of text there. `shouldRouteToCard`'s row-width heuristic does not apply.
    provider.acceptCards();
    bridge.handleEvent(makeRequest('input', {
      title: 'Which files?\n\n1. Router\n2. Models\n\nEnter numbers.',
      placeholder: '1,3',
    }));

    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));
    expect(provider.postedCards[0].kind).toBe('multiSelect');
    expect(mockShowInputBox).not.toHaveBeenCalled();
  });

  // ── The "Type something." follow-up wants prose, not a pick ──────────────

  it('routes a free-text follow-up to a card with a text field', async () => {
    // rpiv's "Type something." escape (rpc-fallback.ts askSingleSelect): since
    // 2.13 the follow-up repeats the option list, so its title has the same
    // shape as a multiple choice. What tells them apart is the placeholder —
    // rpiv prescribes a reply format for multiple choice only, and leaves it
    // empty for the free-text follow-up.
    provider.acceptCards();
    const title = [
      '[REST API] How should I handle it?',
      '',
      '1. Keep the stub — Leave it untouched.',
      '2. Rewrite for aiohttp — Replace the stub.',
      '',
      'Type your answer:',
    ].join('\n');
    bridge.handleEvent(makeRequest('input', { title, placeholder: '' }));

    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));
    const card = provider.postedCards[0];
    expect(card.kind).toBe('text');
    expect(card.header).toBe('REST API');
    expect(card.question).toBe('How should I handle it?');
    // The repeated list is reference material — kept for the user to consult
    // while typing, never a set of choices.
    expect(card.options.map((o) => o.index)).toEqual([1, 2]);
    expect(card.instructions).toBe('Type your answer:');
    expect(mockShowInputBox).not.toHaveBeenCalled();
  });

  it('sends a typed answer to pi verbatim', async () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('input', {
      title: 'How?\n\n1. A — a\n2. B — b\n\nType your answer:',
      placeholder: '',
    }));
    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));

    provider.answerCard('test-id-1', 'my own answer');

    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    // The text is the answer itself: not reformatted, not relabelled.
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      value: 'my own answer',
    });
  });

  it('treats an option list with no placeholder as free text', async () => {
    // No prescribed reply format: the list is reference and the answer is prose.
    provider.acceptCards();
    bridge.handleEvent(makeRequest('input', {
      title: 'How?\n\n1. A — a\n2. B — b\n\nType your answer:',
    }));

    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));
    expect(provider.postedCards[0].kind).toBe('text');
  });

  it('walks rpiv\'s "Type something." round trip end to end', async () => {
    // The real payloads, in the order rpiv sends them: a select carrying the
    // sentinel, then the free-text follow-up that answering it triggers.
    provider.acceptCards();
    bridge.handleEvent(makeRequest('select', {
      title: 'How should I handle it?',
      options: [
        '1. Keep the stub — Leave it untouched.',
        '2. Rewrite for aiohttp — Replace the stub.',
        '3. Type something.',
      ],
    }));

    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));
    expect(provider.postedCards[0].kind).toBe('select');

    // The user picks the sentinel, byte-for-byte.
    provider.answerCard('test-id-1', '3. Type something.');
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      value: '3. Type something.',
    });

    // rpiv comes back for the text — and repeats the option list, which is what
    // made this look like a multiple choice.
    bridge.handleEvent(makeRequest('input', {
      id: 'test-id-2',
      title: [
        'How should I handle it?',
        '',
        '1. Keep the stub — Leave it untouched.',
        '2. Rewrite for aiohttp — Replace the stub.',
        '',
        'Type your answer:',
      ].join('\n'),
      placeholder: '',
    }));

    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(2));
    expect(provider.postedCards[1].kind).toBe('text');

    // And the typed answer goes back as it was written.
    provider.answerCard('test-id-2', 'rewrite it, but keep the stub file');
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(2));
    expect(transport.sentRaw[1]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-2',
      value: 'rewrite it, but keep the stub file',
    });
  });

  it('leaves a plain input prompt as an input box', async () => {
    provider.acceptCards();
    mockShowInputBox.mockResolvedValue('typed');
    bridge.handleEvent(makeRequest('input', { title: 'Enter a value' }));

    await vi.waitFor(() => expect(mockShowInputBox).toHaveBeenCalled());
    expect(provider.postedCards).toHaveLength(0);
  });

  it('leaves the free-text follow-up as an input box', async () => {
    // rpiv's "Type something." escape sends question + "Type your answer:" —
    // two blocks, but no option list, so there is nothing for a card to draw.
    provider.acceptCards();
    mockShowInputBox.mockResolvedValue('my own answer');
    bridge.handleEvent(makeRequest('input', {
      title: '[REST API] How should I handle it?\n\nType your answer:',
    }));

    await vi.waitFor(() => expect(mockShowInputBox).toHaveBeenCalled());
    expect(provider.postedCards).toHaveLength(0);
  });

  // ── Exactly one response on every path (design doc §1) ───────────────────

  it('withdraws the card on timeout and suppresses the late answer', async () => {
    vi.useFakeTimers();
    try {
      provider.acceptCards();
      bridge.handleEvent(makeRequest('select', { options: LONG_OPTIONS, timeout: 5_000 }));
      await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));

      vi.advanceTimersByTime(5_001);
      // The card is withdrawn — from the panel and from the phones — and the
      // question is over: pi auto-resolved its own side, so nothing is written.
      expect(provider.panelWithdrawals).toEqual([{ id: 'test-id-1', reason: 'timeout' }]);
      expect(provider.phoneWithdrawals).toEqual([{ id: 'test-id-1', reason: 'timeout' }]);
      await Promise.resolve();
      expect(transport.sentRaw).toHaveLength(0);

      // The question is closed, so a racing answer has nothing to settle.
      expect(() => provider.answerCard('test-id-1', LONG_OPTIONS[0])).toThrow();
      expect(transport.sentRaw).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends no response when the bridge is disposed while a card is open', async () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('select', { options: LONG_OPTIONS }));
    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));

    bridge.dispose();
    // The card was taken back with the bridge, and an answer after it is
    // an answer to nothing.
    expect(provider.panelWithdrawals).toEqual([{ id: 'test-id-1', reason: 'agentStopped' }]);
    expect(provider.answerFromPhone('test-id-1', { value: LONG_OPTIONS[0] }).status).toBe('unknown');
    await Promise.resolve();

    // The transport is gone; nothing is written and nothing throws.
    expect(transport.sentRaw).toHaveLength(0);
  });

  it('answers exactly once when a card is answered twice', async () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('select', { options: LONG_OPTIONS }));
    await vi.waitFor(() => expect(provider.postedCards).toHaveLength(1));

    provider.answerCard('test-id-1', LONG_OPTIONS[0]);
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    // A second answer is refused by the broker (the fake throws when it does
    // not win, which is itself the guarantee we want).
    expect(() => provider.answerCard('test-id-1', LONG_OPTIONS[1])).toThrow();
    expect(transport.sentRaw).toHaveLength(1);
  });

  it('consumes the request either way, so it never leaks to the webview', () => {
    provider.acceptCards();
    expect(bridge.handleEvent(makeRequest('select', { options: LONG_OPTIONS }))).toBe(true);
  });
});

// ─── Every surface, the first answer wins (remote-control.md §7) ──────────────

describe('UiProtocolBridge — every surface, the first answer wins', () => {
  let bridge: UiProtocolBridge;
  let transport: ReturnType<typeof makeTransport>;
  let provider: ReturnType<typeof makeProvider>;
  let lastQuickPick: () => FakeQuickPick;

  /** bash-restrictions' permission prompt, as it arrives (pi-bash-restrictions index.js). */
  const BASH_TITLE = 'Bash restriction\n\n  rm -rf build/*_tmp && ls *.log';
  const BASH_OPTIONS = ['Allow once', 'Deny', 'Deny & suggest alternative'];

  /** An input box that stays open until its token is cancelled. */
  function inputBoxUntilCancelled(): void {
    mockShowInputBox.mockImplementation(
      (_opts, token) => new Promise((resolve) => token?.onCancellationRequested(() => resolve(undefined))),
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    lastQuickPick = installQuickPickFake();
    bridge = new UiProtocolBridge(makeOutputChannel());
    transport = makeTransport();
    provider = makeProvider();
    bridge.setTransport(transport as unknown as import('../agent/transport').AgentTransport);
    bridge.setProvider(provider as unknown as import('../webview/provider').WingmanViewProvider);
  });

  // ── The phones are offered every question ─────────────────────────────────

  it('offers the permission prompt to the phones as exact text, while VS Code keeps its quick pick', () => {
    bridge.handleEvent(makeRequest('select', { title: BASH_TITLE, options: BASH_OPTIONS }));

    expect(lastQuickPick().shown).toBe(true);
    expect(provider.offeredCards).toHaveLength(1);
    const card = provider.offeredCards[0];
    expect(card).toMatchObject({ kind: 'select', plainText: true });
    // The title exactly as pi sent it: as markdown, `*` and `_` would change the command.
    expect(card.question).toBe(BASH_TITLE);
    expect(card.options.map((o) => o.raw)).toEqual(BASH_OPTIONS);
  });

  it('offers a card-shaped question to the phones as the panel draws it', async () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('select', {
      title: 'How?',
      options: ['1. Keep — Leave it.', '2. Rewrite — Replace it.'],
    }));
    expect(provider.offeredCards).toEqual(provider.postedCards);
    expect(provider.offeredCards[0].plainText).toBeUndefined();
  });

  it('draws a short question in the chat style as exact text too', () => {
    provider.acceptCards();
    bridge.setDialogStyle('chat');
    bridge.handleEvent(makeRequest('select', { title: BASH_TITLE, options: BASH_OPTIONS }));
    expect(provider.postedCards[0]).toMatchObject({ question: BASH_TITLE, plainText: true });
  });

  it('offers a plain input to the phones as a text card with its placeholder', () => {
    inputBoxUntilCancelled();
    bridge.handleEvent(makeRequest('input', { title: 'Suggest an alternative approach', placeholder: 'e.g. "read the file instead"' }));
    expect(mockShowInputBox).toHaveBeenCalled();
    expect(provider.offeredCards[0]).toMatchObject({
      kind: 'text',
      question: 'Suggest an alternative approach',
      options: [],
      placeholder: 'e.g. "read the file instead"',
      plainText: true,
    });
  });

  it('offers a confirm and an editor to the phones', () => {
    mockShowWarningMessage.mockReturnValue(new Promise(() => undefined));
    bridge.handleEvent(makeRequest('confirm', { id: 'c', title: 'Clear session?', message: 'All messages will be lost.' }));
    mockOpenTextDocument.mockReturnValue(new Promise(() => undefined));
    bridge.handleEvent(makeRequest('editor', { id: 'e', title: 'Edit the plan', prefill: 'step 1\nstep 2' }));

    expect(provider.offeredCards[0]).toMatchObject({
      id: 'c',
      kind: 'confirm',
      question: 'Clear session?\n\nAll messages will be lost.',
      plainText: true,
    });
    expect(provider.offeredCards[1]).toMatchObject({
      id: 'e',
      kind: 'editor',
      question: 'Edit the plan',
      prefill: 'step 1\nstep 2',
      plainText: true,
    });
  });

  it('tells the card when pi stops waiting', () => {
    const before = Date.now();
    bridge.handleEvent(makeRequest('select', { id: 'timed', options: BASH_OPTIONS, timeout: 300_000 }));
    bridge.handleEvent(makeRequest('select', { id: 'untimed', options: BASH_OPTIONS }));
    const [timed, untimed] = provider.offeredCards;
    expect(timed.expiresAt).toBeGreaterThanOrEqual(before + 300_000);
    expect(timed.expiresAt).toBeLessThanOrEqual(Date.now() + 300_000);
    expect(untimed.expiresAt).toBeUndefined();
    bridge.dispose();
  });

  // ── The first answer wins ─────────────────────────────────────────────────

  it('takes the phone\'s answer, and closes the quick pick without answering for it', async () => {
    bridge.handleEvent(makeRequest('select', { title: BASH_TITLE, options: BASH_OPTIONS }));
    const pick = lastQuickPick();

    expect(provider.answerFromPhone('test-id-1', { value: 'Allow once' })).toEqual({ status: 'settled' });

    // The pick is hidden — and its hide is not read as the user's Escape.
    expect(pick.disposed).toBe(true);
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({ type: 'extension_ui_response', id: 'test-id-1', value: 'Allow once' });
    await new Promise((r) => setTimeout(r, 0));
    expect(transport.sentRaw).toHaveLength(1);
  });

  it('takes the quick pick\'s answer, and takes the phones\' card back with it', async () => {
    bridge.handleEvent(makeRequest('select', { title: BASH_TITLE, options: BASH_OPTIONS }));
    lastQuickPick().accept(1);

    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toMatchObject({ value: 'Deny' });
    expect(provider.phoneWithdrawals).toEqual([{
      id: 'test-id-1',
      reason: 'answeredElsewhere',
      settled: { answer: { value: 'Deny' }, by: { place: 'native' } },
    }]);
    // The phone that answers a moment later is told it lost, with the answer that counts.
    expect(provider.answerFromPhone('test-id-1', { value: 'Allow once' })).toEqual({
      status: 'late',
      winner: { answer: { value: 'Deny' }, by: { place: 'native' } },
    });
    expect(transport.sentRaw).toHaveLength(1);
  });

  it('counts Escape on the quick pick as the answer, as it always was', async () => {
    bridge.handleEvent(makeRequest('select', { title: BASH_TITLE, options: BASH_OPTIONS }));
    lastQuickPick().hide();

    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({ type: 'extension_ui_response', id: 'test-id-1', cancelled: true });
    expect(provider.phoneWithdrawals[0]?.settled?.answer).toEqual({ cancelled: true });
  });

  it('takes the phone\'s answer to a plain input, and cancels the input box without answering for it', async () => {
    inputBoxUntilCancelled();
    bridge.handleEvent(makeRequest('input', { title: 'Suggest an alternative approach' }));
    await vi.waitFor(() => expect(mockShowInputBox).toHaveBeenCalled());
    const token = mockShowInputBox.mock.calls[0][1];

    provider.answerFromPhone('test-id-1', { value: 'read the file instead' });

    expect(token?.isCancellationRequested).toBe(true);
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({ type: 'extension_ui_response', id: 'test-id-1', value: 'read the file instead' });
    await new Promise((r) => setTimeout(r, 0));
    expect(transport.sentRaw).toHaveLength(1);
  });

  it('takes the panel card back when a phone answers first', async () => {
    provider.acceptCards();
    bridge.handleEvent(makeRequest('select', { options: ['1. Keep — Leave it.', '2. Rewrite — Replace it.'] }));
    provider.answerFromPhone('test-id-1', { value: '2. Rewrite — Replace it.' }, 'phone-7');

    expect(provider.panelWithdrawals).toEqual([{
      id: 'test-id-1',
      reason: 'answeredElsewhere',
      settled: { answer: { value: '2. Rewrite — Replace it.' }, by: { place: 'phone', deviceId: 'phone-7' } },
    }]);
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toMatchObject({ value: '2. Rewrite — Replace it.' });
  });

  // ── confirm ───────────────────────────────────────────────────────────────

  it('keeps the modal for a confirm while Remote Control is off', async () => {
    provider.acceptCards();
    mockShowWarningMessage.mockResolvedValue('No');
    bridge.handleEvent(makeRequest('confirm', { title: 'Clear session?' }));

    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(mockShowWarningMessage).toHaveBeenCalled();
    expect(provider.postedCards).toHaveLength(0);
    expect(transport.sentRaw[0]).toEqual({ type: 'extension_ui_response', id: 'test-id-1', confirmed: false });
  });

  it('draws a confirm as a card in the panel while Remote Control runs', async () => {
    provider.acceptCards();
    provider.startRemote();
    bridge.handleEvent(makeRequest('confirm', { title: 'Clear session?' }));

    expect(mockShowWarningMessage).not.toHaveBeenCalled();
    expect(provider.postedCards[0]).toMatchObject({ kind: 'confirm' });
    // Text cannot answer it: a phone that sends some changes nothing.
    expect(provider.answerFromPhone('test-id-1', { value: 'Yes' }).status).toBe('refused');

    provider.confirmCard('test-id-1', true);
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({ type: 'extension_ui_response', id: 'test-id-1', confirmed: true });
  });

  it('asks a confirm in a Yes / No quick pick when Remote Control runs and the panel cannot show it', async () => {
    provider.startRemote();
    bridge.handleEvent(makeRequest('confirm', { title: 'Clear session?', message: 'All messages will be lost.' }));

    expect(mockShowWarningMessage).not.toHaveBeenCalled();
    const pick = lastQuickPick();
    expect(pick.title).toBe('Clear session?');
    expect(pick.placeholder).toBe('All messages will be lost.');
    expect(pick.items.map((i) => i.label)).toEqual(['Yes', 'No']);

    pick.accept(1);
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({ type: 'extension_ui_response', id: 'test-id-1', confirmed: false });
  });

  it('closes the Yes / No quick pick when a phone answers the confirm', async () => {
    provider.startRemote();
    bridge.handleEvent(makeRequest('confirm', { title: 'Clear session?' }));
    provider.answerFromPhone('test-id-1', { confirmed: true });

    expect(lastQuickPick().disposed).toBe(true);
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({ type: 'extension_ui_response', id: 'test-id-1', confirmed: true });
  });

  // ── editor ────────────────────────────────────────────────────────────────

  it('takes the phone\'s text for an editor, and closes the document without a save prompt', async () => {
    const fakeDoc = { getText: () => 'typed at the computer', isClosed: false, isDirty: true };
    mockOpenTextDocument.mockResolvedValue(fakeDoc);
    mockShowTextDocument.mockResolvedValue({ document: fakeDoc });
    mockExecuteCommand.mockResolvedValue(undefined);
    mockShowQuickPick.mockImplementation(
      (_items, _opts, token) => new Promise((resolve) => token?.onCancellationRequested(() => resolve(undefined))),
    );

    bridge.handleEvent(makeRequest('editor', { title: 'Edit the plan', prefill: 'step 1' }));
    await vi.waitFor(() => expect(mockShowQuickPick).toHaveBeenCalled());
    provider.answerFromPhone('test-id-1', { value: 'step 1\nstep 2 from the phone' });

    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({
      type: 'extension_ui_response',
      id: 'test-id-1',
      value: 'step 1\nstep 2 from the phone',
    });
    // What was typed at the computer is not the answer: reverted, then closed.
    await vi.waitFor(() => {
      const commands = mockExecuteCommand.mock.calls.map((c) => c[0]);
      expect(commands).toContain('workbench.action.closeActiveEditor');
      expect(commands.indexOf('workbench.action.revertActiveEditor')).toBeLessThan(
        commands.indexOf('workbench.action.closeActiveEditor'),
      );
    });
    expect(transport.sentRaw).toHaveLength(1);
  });

  it('never shows the editor\'s prompt when a phone answered while the document was opening', async () => {
    const fakeDoc = { getText: () => '', isClosed: false, isDirty: false };
    let opened!: (doc: typeof fakeDoc) => void;
    mockOpenTextDocument.mockReturnValue(new Promise((resolve) => { opened = resolve; }));
    mockShowTextDocument.mockResolvedValue({ document: fakeDoc });
    mockExecuteCommand.mockResolvedValue(undefined);

    bridge.handleEvent(makeRequest('editor', { title: 'Edit' }));
    await vi.waitFor(() => expect(mockOpenTextDocument).toHaveBeenCalled());
    provider.answerFromPhone('test-id-1', { cancelled: true });
    opened(fakeDoc);

    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(mockShowTextDocument).not.toHaveBeenCalled();
    expect(mockShowQuickPick).not.toHaveBeenCalled();
    expect(transport.sentRaw[0]).toEqual({ type: 'extension_ui_response', id: 'test-id-1', cancelled: true });
  });

  // ── Ending without an answer ──────────────────────────────────────────────

  it('closes the quick pick and the phones\' card when pi\'s deadline passes', async () => {
    vi.useFakeTimers();
    try {
      bridge.handleEvent(makeRequest('select', { title: BASH_TITLE, options: BASH_OPTIONS, timeout: 1_000 }));
      const pick = lastQuickPick();
      vi.advanceTimersByTime(1_001);

      expect(pick.disposed).toBe(true);
      expect(provider.phoneWithdrawals).toEqual([{ id: 'test-id-1', reason: 'timeout' }]);
      await Promise.resolve();
      expect(transport.sentRaw).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes every question back when pi stops, and answers nothing', async () => {
    inputBoxUntilCancelled();
    bridge.handleEvent(makeRequest('select', { id: 'a', title: BASH_TITLE, options: BASH_OPTIONS }));
    const pick = lastQuickPick();
    bridge.handleEvent(makeRequest('input', { id: 'b', title: 'Why?' }));
    await vi.waitFor(() => expect(mockShowInputBox).toHaveBeenCalled());

    bridge.agentStopped();

    expect(pick.disposed).toBe(true);
    expect(mockShowInputBox.mock.calls[0][1]?.isCancellationRequested).toBe(true);
    expect(provider.phoneWithdrawals).toEqual([
      { id: 'a', reason: 'agentStopped' },
      { id: 'b', reason: 'agentStopped' },
    ]);
    await new Promise((r) => setTimeout(r, 0));
    expect(transport.sentRaw).toHaveLength(0);
  });

  it('takes the old pi\'s questions back when the transport is replaced, and answers the new one nothing', async () => {
    bridge.handleEvent(makeRequest('select', { title: BASH_TITLE, options: BASH_OPTIONS }));
    const pick = lastQuickPick();
    const next = makeTransport();
    bridge.setTransport(next as unknown as import('../agent/transport').AgentTransport);

    expect(pick.disposed).toBe(true);
    expect(provider.phoneWithdrawals[0]?.reason).toBe('agentStopped');
    // An answer arriving now must not reach the new pi under the old id.
    expect(provider.answerFromPhone('test-id-1', { value: 'Allow once' }).status).toBe('unknown');
    await new Promise((r) => setTimeout(r, 0));
    expect(next.sentRaw).toHaveLength(0);
    expect(transport.sentRaw).toHaveLength(0);
  });

  it('writes nothing when pi is replaced between an answer and its reply', async () => {
    bridge.handleEvent(makeRequest('select', { title: BASH_TITLE, options: BASH_OPTIONS }));
    // The phone wins; before the reply is written, pi is restarted.
    expect(provider.answerFromPhone('test-id-1', { value: 'Allow once' }).status).toBe('settled');
    const next = makeTransport();
    bridge.setTransport(next as unknown as import('../agent/transport').AgentTransport);

    await new Promise((r) => setTimeout(r, 0));
    // The new pi never gave this id; the old one is gone.
    expect(next.sentRaw).toHaveLength(0);
    expect(transport.sentRaw).toHaveLength(0);
  });

  it('writes nothing when pi stops between an answer and its reply', async () => {
    bridge.handleEvent(makeRequest('select', { title: BASH_TITLE, options: BASH_OPTIONS }));
    lastQuickPick().accept(0);
    bridge.agentStopped();

    await new Promise((r) => setTimeout(r, 0));
    expect(transport.sentRaw).toHaveLength(0);
  });

  it('answers a question asked by the new pi after the old one stopped', async () => {
    bridge.agentStopped();
    bridge.handleEvent(makeRequest('select', { id: 'after', title: BASH_TITLE, options: BASH_OPTIONS }));
    lastQuickPick().accept(0);
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toMatchObject({ id: 'after', value: 'Allow once' });
  });

  it('answers as cancelled rather than leave pi waiting when VS Code\'s own answer is refused', async () => {
    // Never happens through the dialogs — each answers its question's kind,
    // unbounded — but a refusal must not strand pi behind a closed dialog.
    provider.startRemote();
    bridge.handleEvent(makeRequest('confirm', { title: 'Clear session?' }));
    (bridge as unknown as { _settleNative(id: string, answer: UiDialogAnswerValue): void })
      ._settleNative('test-id-1', { value: 'Yes' });

    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({ type: 'extension_ui_response', id: 'test-id-1', cancelled: true });
  });

  it('does not bound what VS Code\'s own dialogs answer', async () => {
    const longLine = 'x'.repeat(MAX_DIALOG_ANSWER_CHARS + 1);
    mockShowInputBox.mockResolvedValue(longLine);
    bridge.handleEvent(makeRequest('input', { id: 'in', title: 'Why?' }));
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({ type: 'extension_ui_response', id: 'in', value: longLine });

    const longText = 'y'.repeat(MAX_EDITOR_ANSWER_CHARS + 1);
    const fakeDoc = { getText: () => longText, isClosed: false, isDirty: false };
    mockOpenTextDocument.mockResolvedValue(fakeDoc);
    mockShowTextDocument.mockResolvedValue({ document: fakeDoc });
    mockShowQuickPick.mockResolvedValue('Submit');
    mockExecuteCommand.mockResolvedValue(undefined);
    bridge.handleEvent(makeRequest('editor', { id: 'ed', title: 'Edit' }));
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(2));
    expect(transport.sentRaw[1]).toEqual({ type: 'extension_ui_response', id: 'ed', value: longText });
  });

  it('cancels every question when the session is replaced, VS Code\'s own dialogs included', async () => {
    bridge.handleEvent(makeRequest('select', { title: BASH_TITLE, options: BASH_OPTIONS }));
    const pick = lastQuickPick();

    expect(provider.resetSession()).toBe(1);

    expect(pick.disposed).toBe(true);
    await vi.waitFor(() => expect(transport.sentRaw).toHaveLength(1));
    expect(transport.sentRaw[0]).toEqual({ type: 'extension_ui_response', id: 'test-id-1', cancelled: true });
  });
});
