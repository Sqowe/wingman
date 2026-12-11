/**
 * Unit tests for WingmanViewProvider message routing.
 *
 * Covers:
 *  - Runtime validation (_validateMessage): known types pass, unknown/malformed drop.
 *  - copyToClipboard: calls vscode.env.clipboard.writeText; error is caught and logged.
 *  - abortTurn: calls controller.sendAbort().
 *  - openExternal: opens valid http/https/mailto URLs; rejects unsafe schemes.
 *  - Size limit: oversized clipboard payload is dropped by validation.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// vi.mock must be called before any import that depends on 'vscode'. Vitest
// hoists vi.mock() calls above imports, so this explicit factory ensures the
// __mocks__/vscode stub is used regardless of ESM resolution order.
vi.mock('vscode', async () => {
  const mod = await import('../__mocks__/vscode');
  return mod;
});

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as nodePath from 'path';
import { WingmanViewProvider } from './provider';
import type { AgentController } from '../agent/controller';
import type { UiDialogMessage } from '../shared/messages';
import { MAX_DIALOG_ANSWER_CHARS, MAX_EDITOR_ANSWER_CHARS, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES } from '../shared/limits';
import { DialogBroker, SETTLED_NOTE_CHARS } from '../ui-protocol/dialog-broker';
import {
  sizeOfJson,
  REMOTE_PART_BYTES,
  RELAY_MAX_FRAME_BYTES,
  base64Encode,
  type RemoteCrypto,
  type RemoteInnerMessage,
} from '@sqowe/remote-protocol';
import { webcrypto } from 'node:crypto';
import { ViewHub, type PhoneSession } from '../remote/view-hub';
import type { DeviceStore, DeviceSessionOptions } from '@sqowe/remote-protocol/host';
import type { HostMessage } from '../shared/messages';

/**
 * A phone's session, without a socket.
 *
 * The provider's side of the phone's channel is the hub; the hub's side of
 * a phone is a session. This one records what the phone was sent.
 */
class FakePhoneSession implements PhoneSession {
  public established = true;
  public readonly sent: RemoteInnerMessage[] = [];
  public greeted = false;

  constructor(private readonly _options: DeviceSessionOptions) {}

  /** The phone greets the host. */
  public greet(): void {
    this.greeted = true;
  }

  public async onFrame(_ct: string): Promise<void> {
    // Nothing to open: the test does not play the crypto.
  }

  public async send(message: RemoteInnerMessage): Promise<boolean> {
    if (!this.greeted && message.t === 'hostBatch') return false;
    if (!this.greeted && message.t === 'hostMessage') {
      const payload = message.message as { type?: unknown } | undefined;
      if (payload?.type !== 'uiDialog') return false;
    }
    this.sent.push(message);
    return true;
  }

  public close(_reason: string): void {
    // Nothing to close.
  }

  public reset(): void {
    // The cards that waited for a greeting are gone.
  }

  /** The numbers of waiting questions read when the hub said they changed. */
  public readonly questionCounts: Array<number | undefined> = [];

  public async questionsChanged(): Promise<boolean> {
    this.questionCounts.push(this._options.waitingQuestions?.());
    return true;
  }

  /** The host messages the phone was sent. */
  public messages(): HostMessage[] {
    return this.sent
      .filter((m): m is Extract<RemoteInnerMessage, { t: 'hostMessage' }> => m.t === 'hostMessage')
      .map((m) => m.message as HostMessage);
  }
}

// ─── Helpers: flush microtask queue ──────────────────────────────────────────

/** Flush the microtask queue (Promises, async/await continuations). */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

// ─── Stub the webview surface ─────────────────────────────────────────────────

function makeWebviewView() {
  let messageHandler: ((msg: unknown) => void) | undefined;
  const postMessage = vi.fn();

  const webview = {
    options: {} as vscode.WebviewOptions,
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: (handler: (msg: unknown) => void) => {
      messageHandler = handler;
      return new vscode.Disposable(() => { messageHandler = undefined; });
    },
    postMessage,
  };

  const view = {
    webview,
    onDidDispose: (_cb: () => void) => new vscode.Disposable(() => {}),
  } as unknown as vscode.WebviewView;

  const sendMessage = (msg: unknown) => {
    if (messageHandler) messageHandler(msg);
  };

  return { view, webview, sendMessage, postMessage };
}

// ─── Minimal AgentController stub ────────────────────────────────────────────

function makeController(opts?: { abortShouldThrow?: boolean }) {
  return {
    outputChannel: vscode.window.createOutputChannel('test'),
    isStreaming: false,
    sendAbort: vi.fn(async () => {
      if (opts?.abortShouldThrow) throw new Error('transport gone');
    }),
    sendPrompt: vi.fn(async (_text: string) => {}),
    sendCommand: vi.fn(async () => ({ type: 'response' as const, success: true })),
    getCommands: vi.fn(async () => {}),
    fetchSessionMessages: vi.fn(async () => [{ role: 'user', content: 'hello' }]),
  };
}

// ─── resolveProvider helper ───────────────────────────────────────────────────

function resolveProvider(opts?: Parameters<typeof makeController>[0] & { imageCapable?: boolean }) {
  const { view, sendMessage, postMessage } = makeWebviewView();
  const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
  const controller = makeController(opts);
  provider.setController(controller as unknown as AgentController);
  provider.resolveWebviewView(
    view,
    {} as vscode.WebviewViewResolveContext,
    { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
  );
  // Signal ready so the provider accepts subsequent messages.
  sendMessage({ type: 'ready' });
  // Seed model state so image gating works in tests.
  if (opts?.imageCapable) {
    provider.postModelState({
      modelId: 'test', modelName: 'TestModel', provider: 'test',
      thinkingLevel: null, supportsImages: true,
    });
  }
  return { provider, controller, sendMessage, postMessage };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('WingmanViewProvider — runtime message validation', () => {
  it('drops null payload', () => {
    const { sendMessage } = resolveProvider();
    expect(() => sendMessage(null)).not.toThrow();
  });

  it('drops payload with unknown type', () => {
    const { sendMessage } = resolveProvider();
    expect(() => sendMessage({ type: 'unknownType', foo: 'bar' })).not.toThrow();
  });

  it('drops payload missing required field (copyToClipboard without text)', () => {
    const { sendMessage } = resolveProvider();
    expect(() => sendMessage({ type: 'copyToClipboard' })).not.toThrow();
  });

  it('drops non-object payload', () => {
    const { sendMessage } = resolveProvider();
    expect(() => sendMessage('hello')).not.toThrow();
  });

  it('drops payload with non-string type', () => {
    const { sendMessage } = resolveProvider();
    expect(() => sendMessage({ type: 42 })).not.toThrow();
  });

  it('drops messages received before the webview sends ready', () => {
    const { view } = makeWebviewView();
    let capturedHandler: ((msg: unknown) => void) | undefined;
    const webview = view.webview as unknown as {
      onDidReceiveMessage: (h: (m: unknown) => void) => vscode.Disposable;
    };
    const origOnMsg = webview.onDidReceiveMessage.bind(webview);
    webview.onDidReceiveMessage = (h) => {
      capturedHandler = h;
      return origOnMsg(h);
    };

    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    const controller = makeController();
    provider.setController(controller as unknown as AgentController);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    // Send abortTurn before ready — should be dropped.
    if (capturedHandler) capturedHandler({ type: 'abortTurn' });
    expect(controller.sendAbort).not.toHaveBeenCalled();
  });

  it('drops non-ready messages after dispose and re-resolve (before new ready)', () => {
    // First resolve + ready cycle.
    const { view: view1, sendMessage: send1 } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    const controller = makeController();
    provider.setController(controller as unknown as AgentController);

    let disposeCallback: (() => void) | undefined;
    const origOnDidDispose = view1.onDidDispose.bind(view1);
    (view1 as unknown as { onDidDispose: typeof view1.onDidDispose }).onDidDispose = (cb) => {
      disposeCallback = cb;
      return origOnDidDispose(cb);
    };

    provider.resolveWebviewView(
      view1,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    send1({ type: 'ready' });

    // Simulate webview disposal (panel hidden/closed).
    disposeCallback?.();

    // Re-resolve with a fresh webview (user re-opens the panel).
    const { view: view2, sendMessage: send2 } = makeWebviewView();
    provider.resolveWebviewView(
      view2,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );

    // abortTurn before new ready — must be dropped.
    send2({ type: 'abortTurn' });
    expect(controller.sendAbort).not.toHaveBeenCalled();

    // After ready, it should go through.
    send2({ type: 'ready' });
    send2({ type: 'abortTurn' });
    expect(controller.sendAbort).toHaveBeenCalledTimes(1);
  });
});

describe('WingmanViewProvider — copyToClipboard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('calls clipboard.writeText with the provided text', async () => {
    const { sendMessage } = resolveProvider();
    const spy = vi.spyOn(vscode.env.clipboard, 'writeText').mockResolvedValue();
    sendMessage({ type: 'copyToClipboard', text: 'hello clipboard' });
    await flushMicrotasks();
    expect(spy).toHaveBeenCalledWith('hello clipboard');
  });

  it('does not throw when clipboard.writeText rejects', async () => {
    const { sendMessage } = resolveProvider();
    vi.spyOn(vscode.env.clipboard, 'writeText').mockRejectedValue(new Error('no clipboard'));
    expect(() => sendMessage({ type: 'copyToClipboard', text: 'x' })).not.toThrow();
    await flushMicrotasks();
  });

  it('drops oversized clipboard payloads (> MAX_CLIPBOARD_BYTES)', () => {
    const { sendMessage } = resolveProvider();
    const spy = vi.spyOn(vscode.env.clipboard, 'writeText').mockResolvedValue();
    // 5 MB + 1 byte — constructed cheaply via repeat of a substring.
    const oversized = 'a'.repeat(5_242_881);
    sendMessage({ type: 'copyToClipboard', text: oversized });
    expect(spy).not.toHaveBeenCalled();
  });

  it('rate-limits bursts: second copy within 200ms is ignored', async () => {
    const { sendMessage } = resolveProvider();
    const spy = vi.spyOn(vscode.env.clipboard, 'writeText').mockResolvedValue();
    sendMessage({ type: 'copyToClipboard', text: 'first' });
    // Send immediately — still within the 200 ms rate-limit window.
    sendMessage({ type: 'copyToClipboard', text: 'second' });
    await flushMicrotasks();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('first');
  });
});

describe('WingmanViewProvider — abortTurn', () => {
  it('calls controller.sendAbort()', async () => {
    const { controller, sendMessage } = resolveProvider();
    sendMessage({ type: 'abortTurn' });
    await flushMicrotasks();
    expect(controller.sendAbort).toHaveBeenCalledTimes(1);
  });
});

describe('WingmanViewProvider — openExternal', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('opens a valid https URL', async () => {
    const { sendMessage } = resolveProvider();
    const spy = vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);
    sendMessage({ type: 'openExternal', url: 'https://example.com/path' });
    await flushMicrotasks();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('opens a valid http URL', async () => {
    const { sendMessage } = resolveProvider();
    const spy = vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);
    sendMessage({ type: 'openExternal', url: 'http://example.com' });
    await flushMicrotasks();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('opens a mailto URL', async () => {
    const { sendMessage } = resolveProvider();
    const spy = vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);
    sendMessage({ type: 'openExternal', url: 'mailto:user@example.com' });
    await flushMicrotasks();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('drops a javascript: URL', async () => {
    const { sendMessage } = resolveProvider();
    const spy = vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);
    sendMessage({ type: 'openExternal', url: 'javascript:alert(1)' });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('drops a data: URL', async () => {
    const { sendMessage } = resolveProvider();
    const spy = vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);
    sendMessage({ type: 'openExternal', url: 'data:text/html,<h1>x</h1>' });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('drops an invalid URL', async () => {
    const { sendMessage } = resolveProvider();
    const spy = vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);
    sendMessage({ type: 'openExternal', url: 'not a url at all' });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('does not produce an unhandled rejection when openExternal rejects', async () => {
    const { sendMessage } = resolveProvider();
    vi.spyOn(vscode.env, 'openExternal').mockRejectedValue(new Error('os error'));
    expect(() =>
      sendMessage({ type: 'openExternal', url: 'https://example.com' }),
    ).not.toThrow();
    await flushMicrotasks();
  });

  it('drops a URL exceeding 2048 characters', async () => {
    const { sendMessage } = resolveProvider();
    const spy = vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);
    const longUrl = 'https://example.com/' + 'a'.repeat(2048);
    sendMessage({ type: 'openExternal', url: longUrl });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('rate-limits bursts: second openExternal within 500ms is ignored', async () => {
    const { sendMessage } = resolveProvider();
    const spy = vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);
    sendMessage({ type: 'openExternal', url: 'https://example.com/first' });
    sendMessage({ type: 'openExternal', url: 'https://example.com/second' });
    await flushMicrotasks();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('WingmanViewProvider — prompt size enforcement', () => {
  it('rejects a prompt exceeding MAX_PROMPT_BYTES with promptRejected', async () => {
    const { sendMessage, postMessage } = resolveProvider();
    // Build a string that exceeds 32 KB when UTF-8 encoded.
    const oversized = 'a'.repeat(32_769);
    sendMessage({ type: 'sendPrompt', text: oversized });
    await flushMicrotasks();
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'promptRejected', reason: 'too-large' }),
    );
  });
});

describe('WingmanViewProvider — session stats / status bar wiring', () => {
  it('calls onSessionStats callback with stats when postSessionStats is called', () => {
    const { provider } = resolveProvider();
    const cb = vi.fn();
    provider.onSessionStats(cb);
    const stats = { totalTokens: 100, totalCost: 0.002, totalMessages: 3 };
    provider.postSessionStats(stats);
    expect(cb).toHaveBeenCalledWith(stats);
  });

  it('calls onSessionStats with null on session reset (onNewSession)', () => {
    // Simulate what AgentController.onNewSession() does: posts null stats.
    const { provider } = resolveProvider();
    const cb = vi.fn();
    provider.onSessionStats(cb);
    provider.postSessionStats(null);
    expect(cb).toHaveBeenCalledWith(null);
  });

  it('does not throw when no onSessionStats callback is registered', () => {
    const { provider } = resolveProvider();
    expect(() => provider.postSessionStats({ totalTokens: 1, totalCost: 0, totalMessages: 1 })).not.toThrow();
    expect(() => provider.postSessionStats(null)).not.toThrow();
  });
});

describe('WingmanViewProvider — commands list flow', () => {
  it('calls controller.getCommands() on ready when no commands are cached', () => {
    const { controller } = resolveProvider();
    // resolveProvider() already sends ready — getCommands must have been called.
    expect(controller.getCommands).toHaveBeenCalledTimes(1);
  });

  it('posts cached commandsList on ready when commands are already available', () => {
    const { view, sendMessage, postMessage } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    const controller = makeController();
    provider.setController(controller as unknown as AgentController);

    // Pre-populate the commands cache before the webview signals ready.
    const cmds = [{ name: '/hello', description: 'Say hello' }];
    provider.postCommandsList(cmds);

    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    sendMessage({ type: 'ready' });

    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'commandsList', commands: cmds }),
    );
    // Should NOT trigger a fresh fetch when cache is populated.
    expect(controller.getCommands).not.toHaveBeenCalled();
  });

  it('calls controller.getCommands() when webview sends requestCommands', async () => {
    const { controller, sendMessage } = resolveProvider();
    const callsBefore = (controller.getCommands as ReturnType<typeof vi.fn>).mock.calls.length;
    sendMessage({ type: 'requestCommands' });
    await flushMicrotasks();
    expect(controller.getCommands).toHaveBeenCalledTimes(callsBefore + 1);
  });

  it('does not trigger a fetch on ready when commands cache is populated', () => {
    const { view, sendMessage } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    const controller = makeController();
    provider.setController(controller as unknown as AgentController);
    provider.postCommandsList([{ name: '/foo', description: 'bar' }]);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    sendMessage({ type: 'ready' });
    expect(controller.getCommands).not.toHaveBeenCalled();
  });
});

describe('WingmanViewProvider — session reset', () => {
  it('posts a sessionReset message to the webview when ready', () => {
    const { provider, postMessage } = resolveProvider();
    provider.postSessionReset();
    expect(postMessage).toHaveBeenCalledWith({ type: 'sessionReset' });
  });

  it('does not post sessionReset before the webview is ready (nothing to clear)', () => {
    const { view, postMessage } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    // No 'ready' sent yet.
    provider.postSessionReset();
    expect(postMessage).not.toHaveBeenCalledWith({ type: 'sessionReset' });
  });
});

describe('WingmanViewProvider — new-session shortcut forwarding', () => {
  it('runs the newSession command when the webview forwards the shortcut', () => {
    const exec = vi.spyOn(vscode.commands, 'executeCommand');
    const { sendMessage } = resolveProvider();
    sendMessage({ type: 'newSession' });
    expect(exec).toHaveBeenCalledWith('sqoweWingman.newSession');
    exec.mockRestore();
  });
});

// ─── postModelState ────────────────────────────────────────────────────────

describe('WingmanViewProvider — postModelState', () => {
  it('posts a modelState message to the webview when ready', () => {
    const { provider, postMessage } = resolveProvider();
    provider.postModelState({ modelId: 'm1', modelName: 'Vision', provider: 'anthropic', thinkingLevel: null, supportsImages: true });
    expect(postMessage).toHaveBeenCalledWith({
      type: 'modelState',
      state: { modelId: 'm1', modelName: 'Vision', provider: 'anthropic', thinkingLevel: null, supportsImages: true },
    });
  });

  it('posts null state when pi is down', () => {
    const { provider, postMessage } = resolveProvider();
    provider.postModelState(null);
    expect(postMessage).toHaveBeenCalledWith({ type: 'modelState', state: null });
  });

  it('replays cached model state on webview ready', async () => {
    const { view: v2, postMessage: pm2, sendMessage: sm2 } = makeWebviewView();
    const p2 = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    p2.setController(makeController() as unknown as AgentController);
    p2.resolveWebviewView(
      v2,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    // Cache model state before webview is ready.
    p2.postModelState({ modelId: 'm2', modelName: 'GPT', provider: 'openai', thinkingLevel: null, supportsImages: false });
    // Not posted yet.
    expect(pm2).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'modelState' }));
    // Signal ready — should replay.
    sm2({ type: 'ready' });
    await flushMicrotasks();
    expect(pm2).toHaveBeenCalledWith({
      type: 'modelState',
      state: { modelId: 'm2', modelName: 'GPT', provider: 'openai', thinkingLevel: null, supportsImages: false },
    });
  });
});

// ─── postChatConfig ─────────────────────────────────────────────────────────

describe('WingmanViewProvider — postChatConfig', () => {
  it('posts a chatConfig message to the webview when ready', () => {
    const { provider, postMessage } = resolveProvider();
    provider.postChatConfig(false);
    expect(postMessage).toHaveBeenCalledWith({ type: 'chatConfig', showViewDiffButton: false });
  });

  it('does not post before the webview signals ready, then replays on ready', async () => {
    const { view: v2, postMessage: pm2, sendMessage: sm2 } = makeWebviewView();
    const p2 = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    p2.setController(makeController() as unknown as AgentController);
    p2.resolveWebviewView(
      v2,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    // Cache chat config before webview is ready.
    p2.postChatConfig(false);
    expect(pm2).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'chatConfig' }));
    // Signal ready — should replay.
    sm2({ type: 'ready' });
    await flushMicrotasks();
    expect(pm2).toHaveBeenCalledWith({ type: 'chatConfig', showViewDiffButton: false });
  });

  it('re-posts chatConfig when pushed again while the webview is already ready', () => {
    // Mirrors the onDidChangeConfiguration path in extension.ts: while the
    // webview is up, a setting change calls postChatConfig again and the new
    // value must be delivered immediately (not buffered or dropped).
    const { provider, postMessage } = resolveProvider();
    provider.postChatConfig(true);
    expect(postMessage).toHaveBeenCalledWith({ type: 'chatConfig', showViewDiffButton: true });
    // Simulate the user changing the setting while running.
    provider.postChatConfig(false);
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'chatConfig', showViewDiffButton: false });
  });
});

// ─── sendPrompt image validation ─────────────────────────────────────────────

describe('WingmanViewProvider — sendPrompt image validation', () => {
  it('passes a clean images array to controller.sendPrompt', async () => {
    const { controller, sendMessage } = resolveProvider({ imageCapable: true });
    sendMessage({
      type: 'sendPrompt',
      text: 'look',
      images: [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    });
    await flushMicrotasks();
    expect(controller.sendPrompt).toHaveBeenCalledWith(
      'look',
      [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    );
  });

  it('drops images with disallowed mimeType', async () => {
    const { controller, sendMessage } = resolveProvider({ imageCapable: true });
    sendMessage({
      type: 'sendPrompt',
      text: 'hi',
      images: [{ data: 'AA==', mimeType: 'image/bmp', size: 1 }],
    });
    await flushMicrotasks();
    // Images array is empty after dropping — sendPrompt called without images.
    expect(controller.sendPrompt).toHaveBeenCalledWith('hi', undefined);
  });

  it('drops images with missing data field', async () => {
    const { controller, sendMessage } = resolveProvider({ imageCapable: true });
    sendMessage({
      type: 'sendPrompt',
      text: 'hi',
      images: [{ data: '', mimeType: 'image/png', size: 0 }],
    });
    await flushMicrotasks();
    expect(controller.sendPrompt).toHaveBeenCalledWith('hi', undefined);
  });

  it('drops images whose decoded size exceeds MAX_IMAGE_BYTES', async () => {
    const { controller, sendMessage } = resolveProvider({ imageCapable: true });
    const oversized = 'A'.repeat(Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 100);
    sendMessage({
      type: 'sendPrompt',
      text: 'hi',
      images: [{ data: oversized, mimeType: 'image/png', size: oversized.length }],
    });
    await flushMicrotasks();
    expect(controller.sendPrompt).toHaveBeenCalledWith('hi', undefined);
  });

  it('keeps an image that fits under MAX_IMAGE_BYTES (a large screenshot)', async () => {
    const { controller, sendMessage } = resolveProvider({ imageCapable: true });
    // Just under the per-image cap — the case that used to be rejected and
    // left the user with no image at all.
    const bytes = MAX_IMAGE_BYTES - 1024;
    const data = 'A'.repeat(Math.ceil((bytes * 4) / 3));
    sendMessage({
      type: 'sendPrompt',
      text: 'look',
      images: [{ data, mimeType: 'image/png', size: bytes }],
    });
    await flushMicrotasks();
    expect(controller.sendPrompt).toHaveBeenCalledWith(
      'look',
      expect.arrayContaining([expect.objectContaining({ mimeType: 'image/png' })]),
    );
  });

  it('stops accumulating images when total payload exceeds MAX_TOTAL_IMAGE_BYTES', async () => {
    const { controller, sendMessage } = resolveProvider({ imageCapable: true });
    // Images that each fit the per-image cap; the last one must be dropped
    // because the ones before it already exhaust the total cap.
    const img = {
      data: 'A'.repeat(Math.ceil((MAX_IMAGE_BYTES * 4) / 3)),
      mimeType: 'image/png',
      size: MAX_IMAGE_BYTES,
    };
    const count = Math.floor(MAX_TOTAL_IMAGE_BYTES / MAX_IMAGE_BYTES) + 1;
    sendMessage({
      type: 'sendPrompt',
      text: 'many',
      images: Array.from({ length: count }, () => img),
    });
    await flushMicrotasks();
    const passedImages = (controller.sendPrompt as ReturnType<typeof vi.fn>).mock.calls[0][1] as unknown[];
    expect(passedImages.length).toBe(count - 1);
  });

  it('clamps to MAX_IMAGES_PER_PROMPT and passes through the rest', async () => {
    const { controller, sendMessage } = resolveProvider({ imageCapable: true });
    const imgs = Array.from({ length: 15 }, () => ({
      data: 'AA==', mimeType: 'image/png', size: 1,
    }));
    sendMessage({ type: 'sendPrompt', text: 'many', images: imgs });
    await flushMicrotasks();
    const passedImages = (controller.sendPrompt as ReturnType<typeof vi.fn>).mock.calls[0][1] as unknown[];
    expect(passedImages).toHaveLength(10);
  });

  it('passes no images field to sendPrompt when images array is absent', async () => {
    const { controller, sendMessage } = resolveProvider();
    sendMessage({ type: 'sendPrompt', text: 'plain text' });
    await flushMicrotasks();
    expect(controller.sendPrompt).toHaveBeenCalledWith('plain text', undefined);
  });

  it('accepts an image-only prompt (empty text + images)', async () => {
    const { controller, sendMessage } = resolveProvider({ imageCapable: true });
    sendMessage({
      type: 'sendPrompt',
      text: '',
      images: [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    });
    await flushMicrotasks();
    expect(controller.sendPrompt).toHaveBeenCalledWith(
      '',
      [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    );
  });

  it('drops images silently when model does not support images (host gate)', async () => {
    // No imageCapable: true — model state is null, so supportsImages=false.
    const { controller, sendMessage } = resolveProvider();
    sendMessage({
      type: 'sendPrompt',
      text: 'hi',
      images: [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    });
    await flushMicrotasks();
    // Images dropped by host gate; text still sent.
    expect(controller.sendPrompt).toHaveBeenCalledWith('hi', undefined);
  });

  it('drops images when ModelState is explicitly text-only (supportsImages=false)', async () => {
    const { provider, controller, sendMessage } = resolveProvider();
    provider.postModelState({
      modelId: 'text-only', modelName: 'TextModel', provider: 'openai',
      thinkingLevel: null, supportsImages: false,
    });
    sendMessage({
      type: 'sendPrompt',
      text: 'describe',
      images: [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    });
    await flushMicrotasks();
    expect(controller.sendPrompt).toHaveBeenCalledWith('describe', undefined);
  });

  it('rejects empty text with no images', async () => {
    const { controller, sendMessage } = resolveProvider();
    sendMessage({ type: 'sendPrompt', text: '' });
    await flushMicrotasks();
    expect(controller.sendPrompt).not.toHaveBeenCalled();
  });

  it('rejects whitespace-only text with no images', async () => {
    const { controller, sendMessage } = resolveProvider();
    sendMessage({ type: 'sendPrompt', text: '   ' });
    await flushMicrotasks();
    expect(controller.sendPrompt).not.toHaveBeenCalled();
  });
});

// ─── Diagnostic channel ─────────────────────────────────────────────────────────

describe('WingmanViewProvider — webview diagnostics', () => {
  /** Controller stub whose output channel records every appended line. */
  function makeCapturingController() {
    const lines: string[] = [];
    return {
      lines,
      controller: {
        outputChannel: {
          appendLine: (line: string) => { lines.push(line); },
          dispose: () => {},
        } as unknown as vscode.OutputChannel,
        isStreaming: false,
        sendAbort: vi.fn(async () => {}),
        sendPrompt: vi.fn(async () => {}),
        sendCommand: vi.fn(async () => ({ type: 'response' as const, success: true })),
        getCommands: vi.fn(async () => {}),
        fetchSessionMessages: vi.fn(async () => []),
      },
    };
  }

  function resolveWithCapturingOutput(): ReturnType<typeof resolveProvider> & { lines: string[] } {
    const { view, sendMessage, postMessage } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    const { lines, controller } = makeCapturingController();
    provider.setController(controller as unknown as AgentController);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    sendMessage({ type: 'ready' });
    return { provider, controller, sendMessage, postMessage, lines };
  }

  it('writes a diag message to the output channel', () => {
    const { sendMessage, lines } = resolveWithCapturingOutput();
    sendMessage({ type: 'diag', scope: 'composer.paste', detail: '2 clipboard item(s)' });
    expect(lines.some((l) => l.includes('[webview] composer.paste: 2 clipboard item(s)'))).toBe(true);
  });

  it('ignores a diag message from an unknown scope', () => {
    const { sendMessage, lines } = resolveWithCapturingOutput();
    sendMessage({ type: 'diag', scope: 'evil.forge', detail: 'spoofed host log line' });
    expect(lines.some((l) => l.includes('spoofed host log line'))).toBe(false);
  });

  it('collapses newlines and caps the length of a diag detail', () => {
    const { sendMessage, lines } = resolveWithCapturingOutput();
    sendMessage({ type: 'diag', scope: 'composer.send', detail: 'first\nsecond\r\nthird' });
    const written = lines.find((l) => l.includes('[webview] composer.send'));
    expect(written).toBeTruthy();
    expect(written!.split('\n')).toHaveLength(1);
    expect(written).toContain('first second third');

    sendMessage({ type: 'diag', scope: 'composer.send', detail: 'x'.repeat(5000) });
    const long = lines.filter((l) => l.includes('[webview] composer.send')).pop();
    expect(long!.length).toBeLessThan(600);
  });

  it('logs the raw image count and the gate decision for sendPrompt', async () => {
    const { sendMessage, lines } = resolveWithCapturingOutput();
    sendMessage({
      type: 'sendPrompt',
      text: 'hi',
      images: [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    });
    await flushMicrotasks();
    // The model state is unknown here, so the host gate drops the image — and
    // says so in the log instead of dropping it silently.
    expect(lines.some((l) => l.includes('sendPrompt: raw images=1'))).toBe(true);
    expect(lines.some((l) => l.includes('DROPPED 1 image(s)'))).toBe(true);
  });

  it('logs the validated image count for a supported image', async () => {
    const { provider, sendMessage, lines } = resolveWithCapturingOutput();
    provider.postModelState({
      modelId: 'test', modelName: 'TestModel', provider: 'test',
      thinkingLevel: null, supportsImages: true,
    });
    sendMessage({
      type: 'sendPrompt',
      text: 'hi',
      images: [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    });
    await flushMicrotasks();
    expect(lines.some((l) => l.includes('validated 1/1 image(s)'))).toBe(true);
  });

  it('acknowledges the prompt with the number of images actually forwarded', async () => {
    const { provider, sendMessage, postMessage } = resolveWithCapturingOutput();
    provider.postModelState({
      modelId: 'test', modelName: 'TestModel', provider: 'test',
      thinkingLevel: null, supportsImages: true,
    });
    sendMessage({
      type: 'sendPrompt',
      text: 'hi',
      images: [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    });
    await flushMicrotasks();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'promptAccepted', imagesSent: 1, imagesDropped: 0, dropReason: null,
    });
  });

  it('acknowledges a prompt without images with zero', async () => {
    const { sendMessage, postMessage } = resolveWithCapturingOutput();
    sendMessage({ type: 'sendPrompt', text: 'hi' });
    await flushMicrotasks();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'promptAccepted', imagesSent: 0, imagesDropped: 0, dropReason: null,
    });
  });

  it('reports the modality gate as the drop reason', async () => {
    const { provider, sendMessage, postMessage } = resolveWithCapturingOutput();
    provider.postModelState({
      modelId: 'text-only', modelName: 'TextModel', provider: 'openai',
      thinkingLevel: null, supportsImages: false,
    });
    sendMessage({
      type: 'sendPrompt',
      text: 'hi',
      images: [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    });
    await flushMicrotasks();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'promptAccepted', imagesSent: 0, imagesDropped: 1, dropReason: 'modality',
    });
  });

  it('reports an unknown model state separately from a text-only model', async () => {
    const { sendMessage, postMessage } = resolveWithCapturingOutput();
    // No model state at all — the host cannot tell whether the model would
    // accept images, and must not claim that it would not.
    sendMessage({
      type: 'sendPrompt',
      text: 'hi',
      images: [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    });
    await flushMicrotasks();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'promptAccepted', imagesSent: 0, imagesDropped: 1, dropReason: 'model-unknown',
    });
  });

  it('reports a rejected payload as a validation drop', async () => {
    const { provider, sendMessage, postMessage } = resolveWithCapturingOutput();
    provider.postModelState({
      modelId: 'test', modelName: 'TestModel', provider: 'test',
      thinkingLevel: null, supportsImages: true,
    });
    sendMessage({
      type: 'sendPrompt',
      text: 'hi',
      // Not an allowed MIME type — the payload is rejected by validation.
      images: [{ data: 'AA==', mimeType: 'image/bmp', size: 1 }],
    });
    await flushMicrotasks();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'promptAccepted', imagesSent: 0, imagesDropped: 1, dropReason: 'validation',
    });
  });

  it('acknowledges an image-only prompt whose image was dropped, and sends nothing', async () => {
    const { provider, controller, sendMessage, postMessage } = resolveWithCapturingOutput();
    provider.postModelState({
      modelId: 'test', modelName: 'TestModel', provider: 'test',
      thinkingLevel: null, supportsImages: false,
    });
    // An image-only prompt: no text, one image that the modality gate drops.
    sendMessage({
      type: 'sendPrompt',
      text: '',
      images: [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    });
    await flushMicrotasks();

    // The loss must be acknowledged — the webview already shows a user turn
    // with an image badge and waits for a warning that never comes otherwise.
    expect(postMessage).toHaveBeenCalledWith({
      type: 'promptAccepted', imagesSent: 0, imagesDropped: 1, dropReason: 'modality',
    });
    // Nothing is left to send, so pi must not be called with an empty prompt.
    expect(controller.sendPrompt).not.toHaveBeenCalled();
  });

  it('acknowledges an image-only prompt whose image failed validation', async () => {
    const { provider, controller, sendMessage, postMessage } = resolveWithCapturingOutput();
    provider.postModelState({
      modelId: 'test', modelName: 'TestModel', provider: 'test',
      thinkingLevel: null, supportsImages: true,
    });
    sendMessage({
      type: 'sendPrompt',
      text: '',
      images: [{ data: 'AA==', mimeType: 'image/bmp', size: 1 }],
    });
    await flushMicrotasks();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'promptAccepted', imagesSent: 0, imagesDropped: 1, dropReason: 'validation',
    });
    expect(controller.sendPrompt).not.toHaveBeenCalled();
  });

  it('sends an image-only prompt whose image survived', async () => {
    const { provider, controller, sendMessage, postMessage } = resolveWithCapturingOutput();
    provider.postModelState({
      modelId: 'test', modelName: 'TestModel', provider: 'test',
      thinkingLevel: null, supportsImages: true,
    });
    sendMessage({
      type: 'sendPrompt',
      text: '',
      images: [{ data: 'AA==', mimeType: 'image/png', size: 1 }],
    });
    await flushMicrotasks();
    expect(controller.sendPrompt).toHaveBeenCalledWith('', [
      { data: 'AA==', mimeType: 'image/png', size: 1 },
    ]);
    expect(postMessage).toHaveBeenCalledWith({
      type: 'promptAccepted', imagesSent: 1, imagesDropped: 0, dropReason: null,
    });
  });
});

// ─── postInstructionFiles ─────────────────────────────────────────────────────────

describe('WingmanViewProvider — postInstructionFiles', () => {
  it('posts an instructionFiles message to the webview when ready', () => {
    const { provider, postMessage } = resolveProvider();
    provider.postInstructionFiles({ files: [{ path: '/a/AGENTS.md', scope: 'global', role: 'context' }] });
    expect(postMessage).toHaveBeenCalledWith({
      type: 'instructionFiles',
      info: { files: [{ path: '/a/AGENTS.md', scope: 'global', role: 'context' }] },
    });
  });

  it('posts null info when pi is down', () => {
    const { provider, postMessage } = resolveProvider();
    provider.postInstructionFiles(null);
    expect(postMessage).toHaveBeenCalledWith({ type: 'instructionFiles', info: null });
  });

  it('replays cached instruction files on webview ready', async () => {
    const { view: v2, postMessage: pm2, sendMessage: sm2 } = makeWebviewView();
    const p2 = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    p2.setController(makeController() as unknown as AgentController);
    p2.resolveWebviewView(
      v2,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    // Cache before webview is ready.
    p2.postInstructionFiles({ files: [] });
    expect(pm2).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'instructionFiles' }));
    // Signal ready — should replay.
    sm2({ type: 'ready' });
    await flushMicrotasks();
    expect(pm2).toHaveBeenCalledWith({ type: 'instructionFiles', info: { files: [] } });
  });

  it('does not replay when instruction files were never set (undefined)', async () => {
    const { view: v3, postMessage: pm3, sendMessage: sm3 } = makeWebviewView();
    const p3 = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    p3.setController(makeController() as unknown as AgentController);
    p3.resolveWebviewView(
      v3,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    sm3({ type: 'ready' });
    await flushMicrotasks();
    expect(pm3).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'instructionFiles' }));
  });
});

// ─── postClaudeMemory ────────────────────────────────────────────

describe('WingmanViewProvider — postClaudeMemory', () => {
  const sample = {
    dir: '/mem',
    count: 1,
    files: [{ path: '/mem/a.md', title: 'Alpha' }],
  };

  it('posts a claudeMemory message to the webview when ready', () => {
    const { provider, postMessage } = resolveProvider();
    provider.postClaudeMemory(sample);
    expect(postMessage).toHaveBeenCalledWith({ type: 'claudeMemory', info: sample });
  });

  it('posts null info when there is no memory folder', () => {
    const { provider, postMessage } = resolveProvider();
    provider.postClaudeMemory(null);
    expect(postMessage).toHaveBeenCalledWith({ type: 'claudeMemory', info: null });
  });

  it('replays cached memory on webview ready', async () => {
    const { view: v2, postMessage: pm2, sendMessage: sm2 } = makeWebviewView();
    const p2 = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    p2.setController(makeController() as unknown as AgentController);
    p2.resolveWebviewView(
      v2,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    // Cache before ready — must not post yet.
    p2.postClaudeMemory(sample);
    expect(pm2).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'claudeMemory' }));
    sm2({ type: 'ready' });
    await flushMicrotasks();
    expect(pm2).toHaveBeenCalledWith({ type: 'claudeMemory', info: sample });
  });

  it('does not replay when memory was never set (undefined)', async () => {
    const { view: v3, postMessage: pm3, sendMessage: sm3 } = makeWebviewView();
    const p3 = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    p3.setController(makeController() as unknown as AgentController);
    p3.resolveWebviewView(
      v3,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    sm3({ type: 'ready' });
    await flushMicrotasks();
    expect(pm3).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'claudeMemory' }));
  });
});

// ─── postCodexMemory ───────────────────────────────────────────

describe('WingmanViewProvider — postCodexMemory', () => {
  const sample = {
    dir: '/codex/memories_v2',
    count: 2,
    files: [
      { path: '/codex/memories_v2/memory_summary.md', title: 'memory_summary.md' },
      { path: '/codex/memories_v2/MEMORY.md', title: 'MEMORY.md' },
    ],
  };

  it('posts a codexMemory message to the webview when ready', () => {
    const { provider, postMessage } = resolveProvider();
    provider.postCodexMemory(sample);
    expect(postMessage).toHaveBeenCalledWith({ type: 'codexMemory', info: sample });
  });

  it('posts null info when there is no Codex memory store', () => {
    const { provider, postMessage } = resolveProvider();
    provider.postCodexMemory(null);
    expect(postMessage).toHaveBeenCalledWith({ type: 'codexMemory', info: null });
  });

  it('replays cached Codex memory on webview ready', async () => {
    const { view: v2, postMessage: pm2, sendMessage: sm2 } = makeWebviewView();
    const p2 = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    p2.setController(makeController() as unknown as AgentController);
    p2.resolveWebviewView(
      v2,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    p2.postCodexMemory(sample);
    expect(pm2).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'codexMemory' }));
    sm2({ type: 'ready' });
    await flushMicrotasks();
    expect(pm2).toHaveBeenCalledWith({ type: 'codexMemory', info: sample });
  });

  it('does not replay when Codex memory was never set (undefined)', async () => {
    const { view: v3, postMessage: pm3, sendMessage: sm3 } = makeWebviewView();
    const p3 = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    p3.setController(makeController() as unknown as AgentController);
    p3.resolveWebviewView(
      v3,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    sm3({ type: 'ready' });
    await flushMicrotasks();
    expect(pm3).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'codexMemory' }));
  });
});

// ─── openFile / openFolder (symlink-safe memory-dir guard) ──────────────────

describe('WingmanViewProvider — openFile / openFolder', () => {
  let tmpDir: string;
  let memDir: string;
  let fileA: string;

  beforeEach(() => {
    vi.restoreAllMocks();
    // Real files on disk — the guard canonicalises with fs.realpathSync.
    tmpDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'wingman-mem-'));
    memDir = nodePath.join(tmpDir, 'memory');
    fs.mkdirSync(memDir);
    fileA = nodePath.join(memDir, 'a.md');
    fs.writeFileSync(fileA, '# Alpha');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('opens a file inside the reported memory dir', async () => {
    const { provider, sendMessage } = resolveProvider();
    provider.postClaudeMemory({ dir: memDir, count: 1, files: [{ path: fileA, title: 'A' }] });
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFile', path: fileA });
    await flushMicrotasks();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe('vscode.open');
  });

  it('accepts either reported memory dir (Claude and Codex anchors)', async () => {
    // Both sources report their own dir; a file from the Codex store must open
    // even though the Claude dir was reported too (and vice versa).
    const codexDir = nodePath.join(tmpDir, 'memories_v2');
    fs.mkdirSync(codexDir);
    const codexFile = nodePath.join(codexDir, 'memory_summary.md');
    fs.writeFileSync(codexFile, 'v1');
    const { provider, sendMessage } = resolveProvider();
    provider.postClaudeMemory({ dir: memDir, count: 1, files: [{ path: fileA, title: 'A' }] });
    provider.postCodexMemory({ dir: codexDir, count: 1, files: [{ path: codexFile, title: 'memory_summary.md' }] });
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFile', path: codexFile });
    await flushMicrotasks();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe('vscode.open');
    // And the Codex store's dir itself can be revealed via openFolder.
    sendMessage({ type: 'openFolder', path: codexDir });
    await flushMicrotasks();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1][0]).toBe('revealFileInOS');
  });

  it('rejects a path outside the memory dir (path traversal)', async () => {
    const outside = nodePath.join(tmpDir, 'passwd');
    fs.writeFileSync(outside, 'secret');
    const { provider, sendMessage } = resolveProvider();
    provider.postClaudeMemory({ dir: memDir, count: 1, files: [{ path: fileA, title: 'A' }] });
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFile', path: nodePath.join(memDir, '..', 'passwd') });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects a symlink inside the dir that escapes it (symlink-safe)', async () => {
    const secret = nodePath.join(tmpDir, 'secret.md');
    fs.writeFileSync(secret, 'top secret');
    const link = nodePath.join(memDir, 'link.md');
    let symlinkOk = true;
    try {
      fs.symlinkSync(secret, link);
    } catch {
      // Symlink creation may be unavailable (e.g. restricted CI).
      symlinkOk = false;
    }
    if (!symlinkOk) {
      // eslint-disable-next-line no-console
      console.warn('[provider.test] skipping symlink-escape assertion: symlinks unavailable');
      return;
    }
    const { provider, sendMessage } = resolveProvider();
    provider.postClaudeMemory({ dir: memDir, count: 1, files: [{ path: link, title: 'Link' }] });
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFile', path: link });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects a sibling dir that shares a name prefix', async () => {
    const sibling = nodePath.join(tmpDir, 'memory-evil');
    fs.mkdirSync(sibling);
    const evil = nodePath.join(sibling, 'secret.md');
    fs.writeFileSync(evil, 'secret');
    const { provider, sendMessage } = resolveProvider();
    provider.postClaudeMemory({ dir: memDir, count: 0, files: [] });
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFile', path: evil });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects when no memory dir has been reported', async () => {
    const { sendMessage } = resolveProvider();
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFile', path: fileA });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects openFile when the target is a directory', async () => {
    const { provider, sendMessage } = resolveProvider();
    provider.postClaudeMemory({ dir: memDir, count: 0, files: [] });
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFile', path: memDir });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('reveals the memory folder via revealFileInOS on openFolder', async () => {
    const { provider, sendMessage } = resolveProvider();
    provider.postClaudeMemory({ dir: memDir, count: 0, files: [] });
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFolder', path: memDir });
    await flushMicrotasks();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe('revealFileInOS');
  });

  it('rejects openFolder when the target is a file (not a directory)', async () => {
    const { provider, sendMessage } = resolveProvider();
    provider.postClaudeMemory({ dir: memDir, count: 1, files: [{ path: fileA, title: 'A' }] });
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFolder', path: fileA });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects openFolder outside the reported dir', async () => {
    const sibling = nodePath.join(tmpDir, 'memory-evil');
    fs.mkdirSync(sibling);
    const { provider, sendMessage } = resolveProvider();
    provider.postClaudeMemory({ dir: memDir, count: 0, files: [] });
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFolder', path: sibling });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects openFolder on a subdirectory of the memory dir (exact-dir contract)', async () => {
    const subdir = nodePath.join(memDir, 'sub');
    fs.mkdirSync(subdir);
    const { provider, sendMessage } = resolveProvider();
    provider.postClaudeMemory({ dir: memDir, count: 0, files: [] });
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFolder', path: subdir });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('surfaces a warning when vscode.open fails (missing file)', async () => {
    const { provider, sendMessage } = resolveProvider();
    provider.postClaudeMemory({ dir: memDir, count: 1, files: [{ path: fileA, title: 'A' }] });
    vi.spyOn(vscode.commands, 'executeCommand').mockRejectedValue(new Error('not found'));
    const warn = vi.spyOn(vscode.window, 'showWarningMessage');
    expect(() => sendMessage({ type: 'openFile', path: fileA })).not.toThrow();
    await flushMicrotasks();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('still attempts to open a stale (deleted) file inside the dir, then warns', async () => {
    const stale = nodePath.join(memDir, 'gone.md');
    const { provider, sendMessage } = resolveProvider();
    // Reported but never created on disk (deleted between report and click).
    provider.postClaudeMemory({ dir: memDir, count: 1, files: [{ path: stale, title: 'Gone' }] });
    const spy = vi.spyOn(vscode.commands, 'executeCommand').mockRejectedValue(new Error('ENOENT'));
    const warn = vi.spyOn(vscode.window, 'showWarningMessage');
    sendMessage({ type: 'openFile', path: stale });
    await flushMicrotasks();
    // Containment passes (path is inside the dir), open is attempted, then warns.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe('vscode.open');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('rejects a stale path OUTSIDE the dir even when it does not exist', async () => {
    const staleOutside = nodePath.join(tmpDir, 'gone-outside.md');
    const { provider, sendMessage } = resolveProvider();
    provider.postClaudeMemory({ dir: memDir, count: 0, files: [] });
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFile', path: staleOutside });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });

  it('drops an openFile message with a non-string path', () => {
    const { sendMessage } = resolveProvider();
    expect(() => sendMessage({ type: 'openFile' })).not.toThrow();
  });

  it('clears memory state on a null report: posts null and rejects opens', async () => {
    const { provider, sendMessage, postMessage } = resolveProvider();
    // First a valid report, then a null report (e.g. switching to a project with
    // no memory folder) must clear state so stale entries can't be opened.
    provider.postClaudeMemory({ dir: memDir, count: 1, files: [{ path: fileA, title: 'A' }] });
    provider.postClaudeMemory(null);
    expect(postMessage).toHaveBeenCalledWith({ type: 'claudeMemory', info: null });
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    sendMessage({ type: 'openFile', path: fileA });
    sendMessage({ type: 'openFolder', path: memDir });
    await flushMicrotasks();
    expect(spy).not.toHaveBeenCalled();
  });
});

// ─── Question cards (blocking, answer-bearing) ────────────────────────────────
//
// A card carries a question pi is BLOCKED on. The provider is the panel's and
// the phones' side of the DialogBroker: it shows the card and hands every
// answer to the broker, whose outcome is what pi gets. The invariant under
// test is that the outcome settles exactly once — on an answer, a dismissal,
// a withdrawal, a session reset, or webview teardown — and that a leak here
// would deadlock the agent (docs/design/in-chat-question-cards.md §1, §6;
// docs/design/remote-control.md §7).

/** A question opened in a broker the provider is given, and shown in the panel. */
function ask(provider: WingmanViewProvider, card: UiDialogMessage) {
  const broker = new DialogBroker();
  provider.setDialogBroker(broker);
  const outcome = broker.open(card);
  const shown = provider.showDialogCard(card);
  return { broker, outcome, shown };
}

/** Whether a promise has settled, without waiting for it. */
async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  const marker = Symbol('pending');
  return (await Promise.race([promise, Promise.resolve(marker)])) !== marker;
}

/** The withdrawals the panel was posted. */
function panelCancels(postMessage: ReturnType<typeof vi.fn>): unknown[] {
  return postMessage.mock.calls.map((call) => call[0] as { type: string }).filter((m) => m.type === 'uiDialogCancel');
}

/** A phone channel double. */
function makeChannel() {
  return { post: vi.fn(), postTo: vi.fn(), agentEvent: vi.fn(), withdrawDialog: vi.fn(), resetSession: vi.fn() };
}

const QUESTION: UiDialogMessage = {
  type: 'uiDialog',
  id: 'req-1',
  kind: 'select',
  question: 'How should I handle it?',
  header: 'REST API file',
  options: [
    { raw: '1. Keep — Leave it.', index: 1, headline: 'Keep', description: 'Leave it.' },
    { raw: '2. Rewrite — Replace it.', index: 2, headline: 'Rewrite', description: 'Replace it.' },
  ],
};

describe('WingmanViewProvider — question cards', () => {
  const CARD = QUESTION;

  it('posts the card to the webview and settles with the answer', async () => {
    const { provider, sendMessage, postMessage } = resolveProvider();
    const { outcome, shown } = ask(provider, CARD);
    expect(shown).toBe(true);
    expect(postMessage).toHaveBeenCalledWith(CARD);

    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', value: '2. Rewrite — Replace it.' });

    await expect(outcome).resolves.toEqual({
      kind: 'answered',
      answer: { value: '2. Rewrite — Replace it.' },
      by: { place: 'panel' },
    });
    // The panel answered: it is told nothing more.
    expect(panelCancels(postMessage)).toEqual([]);
  });

  it('settles with a dismissal', async () => {
    const { provider, sendMessage } = resolveProvider();
    const { outcome } = ask(provider, CARD);
    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', cancelled: true });
    await expect(outcome).resolves.toMatchObject({ kind: 'answered', answer: { cancelled: true } });
  });

  it('settles a confirm card with Yes or No', async () => {
    const { provider, sendMessage } = resolveProvider();
    const { outcome } = ask(provider, { type: 'uiDialog', id: 'c', kind: 'confirm', question: 'Sure?', options: [] });
    sendMessage({ type: 'uiDialogAnswer', id: 'c', confirmed: false });
    await expect(outcome).resolves.toMatchObject({ kind: 'answered', answer: { confirmed: false } });
  });

  it('does not show the card when the webview has not signalled ready', () => {
    // The host must fall back to a native dialog rather than block pi.
    const { view } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    // No `ready` sent.
    expect(ask(provider, CARD).shown).toBe(false);
  });

  it('does not show the card when there is no webview at all', () => {
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    expect(ask(provider, CARD).shown).toBe(false);
  });

  it('does not show a card whose question is already over', () => {
    const { provider, postMessage } = resolveProvider();
    const broker = new DialogBroker();
    provider.setDialogBroker(broker);
    void broker.open(CARD);
    broker.settle('req-1', { cancelled: true }, { place: 'native' });
    expect(provider.showDialogCard(CARD)).toBe(false);
    expect(postMessage).not.toHaveBeenCalledWith(CARD);
  });

  it('re-posts an open card when the webview reloads', () => {
    const { provider, sendMessage, postMessage } = resolveProvider();
    ask(provider, CARD);
    postMessage.mockClear();

    // A reloaded webview signals ready again; the request id is unchanged, so a
    // later answer still correlates (design doc §6).
    sendMessage({ type: 'ready' });
    expect(postMessage).toHaveBeenCalledWith(CARD);
  });

  it('does not re-post a card whose question is over', () => {
    const { provider, sendMessage, postMessage } = resolveProvider();
    ask(provider, CARD);
    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', value: '1. Keep — Leave it.' });
    postMessage.mockClear();
    sendMessage({ type: 'ready' });
    expect(postMessage).not.toHaveBeenCalledWith(CARD);
  });

  it('drops an answer for an unknown id', async () => {
    const { provider, sendMessage } = resolveProvider();
    const { outcome } = ask(provider, CARD);

    // Wrong id: must not settle the open card.
    sendMessage({ type: 'uiDialogAnswer', id: 'someone-else', value: 'x' });
    expect(await isSettled(outcome)).toBe(false);

    // The real answer still works.
    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', value: '1. Keep — Leave it.' });
    await expect(outcome).resolves.toMatchObject({ answer: { value: '1. Keep — Leave it.' } });
  });

  it('ignores a duplicate answer for the same card, without telling the panel it lost', async () => {
    const { provider, sendMessage, postMessage } = resolveProvider();
    const { outcome } = ask(provider, CARD);

    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', value: '1. Keep — Leave it.' });
    await expect(outcome).resolves.toMatchObject({ answer: { value: '1. Keep — Leave it.' } });

    // A second answer from the same panel is not a race it lost: its card
    // already shows the answer that counts.
    expect(() => sendMessage({ type: 'uiDialogAnswer', id: 'req-1', value: 'other' })).not.toThrow();
    expect(panelCancels(postMessage)).toEqual([]);
  });

  it('cancels an open card on session reset', async () => {
    const { provider, postMessage } = resolveProvider();
    const { outcome } = ask(provider, CARD);

    provider.postSessionReset();

    // pi gets an answer rather than being left blocked on a cleared transcript.
    await expect(outcome).resolves.toEqual({ kind: 'ended', reason: 'sessionReset' });
    expect(postMessage).toHaveBeenCalledWith({ type: 'sessionReset' });
    // The reset says it for every card at once.
    expect(panelCancels(postMessage)).toEqual([]);
  });

  it('takes the card back with a note when pi\'s deadline passes', () => {
    const { provider, postMessage } = resolveProvider();
    const { broker } = ask(provider, CARD);
    broker.expire('req-1');
    expect(panelCancels(postMessage)).toEqual([{ type: 'uiDialogCancel', id: 'req-1', reason: 'timeout' }]);
  });

  it('takes the card back with the answer that counts when VS Code\'s own dialog answers it', () => {
    const { provider, postMessage } = resolveProvider();
    const { broker } = ask(provider, CARD);
    broker.settle('req-1', { value: '1. Keep — Leave it.' }, { place: 'native' });
    expect(panelCancels(postMessage)).toEqual([{
      type: 'uiDialogCancel',
      id: 'req-1',
      reason: 'answeredElsewhere',
      answer: { value: '1. Keep — Leave it.' },
    }]);
  });

  it('rejects a malformed answer: no id', () => {
    const { provider, sendMessage } = resolveProvider();
    ask(provider, CARD);
    expect(() => sendMessage({ type: 'uiDialogAnswer', value: 'x' })).not.toThrow();
  });

  it('rejects an answer carrying two answers at once', async () => {
    const { provider, sendMessage } = resolveProvider();
    const { outcome } = ask(provider, CARD);

    // The wire type forbids these; the validator must too, or one of the two
    // would be silently discarded.
    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', value: 'x', cancelled: true });
    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', confirmed: true, cancelled: true });
    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', confirmed: true, value: 'x' });
    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', confirmed: 'yes' });
    expect(await isSettled(outcome)).toBe(false);
  });

  it('refuses an oversized answer to a select, and takes an editor\'s longer one', async () => {
    const { provider, sendMessage } = resolveProvider();
    const { outcome } = ask(provider, CARD);
    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', value: 'x'.repeat(MAX_DIALOG_ANSWER_CHARS + 1) });
    expect(await isSettled(outcome)).toBe(false);

    const editor = ask(provider, { type: 'uiDialog', id: 'e', kind: 'editor', question: 'Edit', options: [], prefill: '' });
    sendMessage({ type: 'uiDialogAnswer', id: 'e', value: 'x'.repeat(MAX_EDITOR_ANSWER_CHARS + 1) });
    expect(await isSettled(editor.outcome)).toBe(false);
    sendMessage({ type: 'uiDialogAnswer', id: 'e', value: 'x'.repeat(MAX_DIALOG_ANSWER_CHARS + 1) });
    await expect(editor.outcome).resolves.toMatchObject({ kind: 'answered' });
  });

  it('accepts an empty answer value as "none selected"', async () => {
    const { provider, sendMessage } = resolveProvider();
    const { outcome } = ask(provider, CARD);
    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', value: '' });
    await expect(outcome).resolves.toMatchObject({ answer: { value: '' } });
  });
});

describe('WingmanViewProvider — question cards on webview teardown', () => {
  /** Like makeWebviewView, but captures the onDidDispose callback so it can fire. */
  function makeDisposableWebviewView() {
    let messageHandler: ((msg: unknown) => void) | undefined;
    let disposeCb: (() => void) | undefined;
    const postMessage = vi.fn();

    const webview = {
      options: {} as vscode.WebviewOptions,
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (uri: vscode.Uri) => uri,
      onDidReceiveMessage: (handler: (msg: unknown) => void) => {
        messageHandler = handler;
        return new vscode.Disposable(() => { messageHandler = undefined; });
      },
      postMessage,
    };

    const view = {
      webview,
      onDidDispose: (cb: () => void) => {
        disposeCb = cb;
        return new vscode.Disposable(() => {});
      },
    } as unknown as vscode.WebviewView;

    return {
      view,
      postMessage,
      sendMessage: (msg: unknown) => { if (messageHandler) messageHandler(msg); },
      dispose: () => { disposeCb?.(); },
    };
  }

  /** A provider with a ready panel that can be closed. */
  function openPanel(provider: WingmanViewProvider) {
    const panel = makeDisposableWebviewView();
    provider.resolveWebviewView(
      panel.view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    panel.sendMessage({ type: 'ready' });
    return panel;
  }

  function makeProvider(): WingmanViewProvider {
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    return provider;
  }

  it('dismisses open cards when the webview is disposed and Remote Control is off', async () => {
    const provider = makeProvider();
    const panel = openPanel(provider);
    const { outcome, shown } = ask(provider, QUESTION);
    expect(shown).toBe(true);

    // The surface that was going to answer is gone. pi must still get a response.
    panel.dispose();

    await expect(outcome).resolves.toEqual({
      kind: 'answered',
      answer: { cancelled: true },
      by: { place: 'panel' },
    });
  });

  it('keeps the question for the phones while Remote Control runs, and shows it again in the panel that comes back', async () => {
    const provider = makeProvider();
    const channel = makeChannel();
    provider.setPhoneChannel(channel);
    const first = openPanel(provider);
    const { outcome } = ask(provider, QUESTION);

    first.dispose();

    // Losing one surface does not answer the question (§7.4).
    expect(await isSettled(outcome)).toBe(false);
    expect(channel.withdrawDialog).not.toHaveBeenCalled();

    const second = openPanel(provider);
    expect(second.postMessage).toHaveBeenCalledWith(QUESTION);
    second.sendMessage({ type: 'uiDialogAnswer', id: 'req-1', value: '1. Keep — Leave it.' });
    await expect(outcome).resolves.toMatchObject({ answer: { value: '1. Keep — Leave it.' } });
  });

  it('dismisses the questions kept for the phones when Remote Control stops while the panel is closed', async () => {
    const provider = makeProvider();
    provider.setPhoneChannel(makeChannel());
    const panel = openPanel(provider);
    const { outcome } = ask(provider, QUESTION);
    panel.dispose();

    // Nothing shows the question any more.
    provider.setPhoneChannel(undefined);

    await expect(outcome).resolves.toMatchObject({ kind: 'answered', answer: { cancelled: true } });
  });

  it('keeps the panel\'s questions open when Remote Control stops while the panel is open', async () => {
    const provider = makeProvider();
    provider.setPhoneChannel(makeChannel());
    openPanel(provider);
    const { outcome } = ask(provider, QUESTION);

    provider.setPhoneChannel(undefined);

    expect(await isSettled(outcome)).toBe(false);
  });
});

describe('WingmanViewProvider — pairing cards', () => {
  const CARD = {
    type: 'pairingCode' as const,
    id: 'pair-1',
    rows: ['111', '101', '111'],
    link: 'https://relay.example.com/pair#m=machine-1&s=abc',
    expiresAt: 1_700_000_300_000,
    status: 'waiting' as const,
  };

  it('keeps a card and re-posts it when the webview reports ready', () => {
    // The chat panel may be closed when the pairing is begun: the code must
    // not be lost because the webview was not listening yet.
    const { view, sendMessage, postMessage } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );

    provider.postPairingCode(CARD);
    expect(postMessage).toHaveBeenCalledWith(CARD);

    // The panel comes up and says it is ready.
    postMessage.mockClear();
    sendMessage({ type: 'ready' });
    expect(postMessage).toHaveBeenCalledWith(CARD);
  });

  it('re-posts the latest state of an attempt, not the first one', () => {
    const { view, sendMessage, postMessage } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );

    provider.postPairingCode(CARD);
    const approved = { ...CARD, status: 'approved' as const, deviceName: 'iPhone' };
    provider.postPairingCode(approved);

    postMessage.mockClear();
    sendMessage({ type: 'ready' });
    const cards = postMessage.mock.calls
      .map((call) => call[0] as { type: string })
      .filter((message) => message.type === 'pairingCode');
    expect(cards).toHaveLength(1);
    expect(postMessage).toHaveBeenCalledWith(approved);
  });

  it('keeps a live code when the buffer is full of finished ones', () => {
    // The buffer is bounded. A code that can still be scanned is what it is
    // for: the finished cards go first.
    const { view, sendMessage, postMessage } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );

    provider.postPairingCode(CARD); // the oldest, and still live
    for (let i = 0; i < 30; i++) {
      provider.postPairingCode({ ...CARD, id: `done-${i}`, status: 'expired' });
    }

    postMessage.mockClear();
    sendMessage({ type: 'ready' });
    const cards = postMessage.mock.calls
      .map((call) => call[0] as { type: string; id?: string })
      .filter((message) => message.type === 'pairingCode');
    expect(cards).toHaveLength(20);
    expect(cards.some((card) => card.id === CARD.id)).toBe(true);
    // The newest finished cards are the ones kept.
    expect(cards.some((card) => card.id === 'done-29')).toBe(true);
    expect(cards.some((card) => card.id === 'done-0')).toBe(false);
  });
});

// ─── The phone's side ─────────────────────────────────────────────────────────

describe('WingmanViewProvider — a message from a phone', () => {
  it('sends the prompt the phone typed', async () => {
    const { provider, controller } = resolveProvider();
    provider.handleRemoteClientMessage('device-1', { type: 'sendPrompt', text: 'hello' });
    await flushMicrotasks();
    expect(controller.sendPrompt).toHaveBeenCalledWith('hello', undefined);
  });

  it('stops the agent when the phone says so', async () => {
    const { provider, controller } = resolveProvider();
    provider.handleRemoteClientMessage('device-1', { type: 'abortTurn' });
    await flushMicrotasks();
    expect(controller.sendAbort).toHaveBeenCalled();
  });

  it('drops a message it does not know', () => {
    const { provider, controller } = resolveProvider();
    provider.handleRemoteClientMessage('device-1', { type: 'nonsense' });
    expect(controller.sendPrompt).not.toHaveBeenCalled();
  });

  it('settles the question when the phone answers it', async () => {
    const { provider, postMessage } = resolveProvider();
    const { outcome } = ask(provider, { type: 'uiDialog', id: 'req-1', kind: 'select', question: 'Allow?', options: [] });
    provider.handleRemoteClientMessage('device-1', {
      type: 'uiDialogAnswer',
      id: 'req-1',
      value: 'yes',
    });
    expect(await outcome).toEqual({
      kind: 'answered',
      answer: { value: 'yes' },
      by: { place: 'phone', deviceId: 'device-1' },
    });
    // The card in the panel is withdrawn: the question was answered on the
    // phone, and the panel must not offer it again. It says what the answer was.
    expect(panelCancels(postMessage)).toEqual([
      { type: 'uiDialogCancel', id: 'req-1', reason: 'answeredElsewhere', answer: { value: 'yes' } },
    ]);
  });

  it('tells a phone whose answer came second, with the answer that counts', () => {
    const { provider, sendMessage } = resolveProvider();
    const channel = makeChannel();
    provider.setPhoneChannel(channel);
    ask(provider, QUESTION);
    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', value: '1. Keep — Leave it.' });

    provider.handleRemoteClientMessage('device-1', { type: 'uiDialogAnswer', id: 'req-1', value: '2. Rewrite — Replace it.' });

    expect(channel.postTo).toHaveBeenCalledWith('device-1', {
      type: 'uiDialogCancel',
      id: 'req-1',
      reason: 'alreadyAnswered',
      answer: { value: '1. Keep — Leave it.' },
    });
  });

  it('tells the panel when its answer came second', () => {
    const { provider, sendMessage, postMessage } = resolveProvider();
    provider.setPhoneChannel(makeChannel());
    ask(provider, QUESTION);
    provider.handleRemoteClientMessage('device-1', { type: 'uiDialogAnswer', id: 'req-1', cancelled: true });
    postMessage.mockClear();

    sendMessage({ type: 'uiDialogAnswer', id: 'req-1', value: '1. Keep — Leave it.' });

    expect(panelCancels(postMessage)).toEqual([
      { type: 'uiDialogCancel', id: 'req-1', reason: 'alreadyAnswered', answer: { cancelled: true } },
    ]);
  });

  it('refuses a phone\'s text for a Yes / No question, and keeps it open', async () => {
    const { provider } = resolveProvider();
    const { outcome } = ask(provider, { type: 'uiDialog', id: 'c', kind: 'confirm', question: 'Sure?', options: [] });
    provider.handleRemoteClientMessage('device-1', { type: 'uiDialogAnswer', id: 'c', value: 'Yes' });
    expect(await isSettled(outcome)).toBe(false);
    provider.handleRemoteClientMessage('device-1', { type: 'uiDialogAnswer', id: 'c', confirmed: true });
    await expect(outcome).resolves.toMatchObject({ answer: { confirmed: true } });
  });

  it('offers every question to the phones, and takes it back from all but the phone that answered', () => {
    const { provider } = resolveProvider();
    const channel = makeChannel();
    provider.setPhoneChannel(channel);
    const broker = new DialogBroker();
    provider.setDialogBroker(broker);
    const card: UiDialogMessage = { type: 'uiDialog', id: 'q', kind: 'select', question: 'Allow?', options: [], plainText: true };
    void broker.open(card);

    // A permission prompt VS Code shows in a quick pick: the panel has no card.
    provider.offerDialogToPhones(card);
    expect(channel.post).toHaveBeenCalledWith(card);

    provider.handleRemoteClientMessage('device-2', { type: 'uiDialogAnswer', id: 'q', value: 'Allow once' });
    expect(channel.withdrawDialog).toHaveBeenCalledWith('q', 'device-2', 'answeredElsewhere', { value: 'Allow once' });
  });

  it('ignores an answer for a question that is not open', () => {
    const { provider } = resolveProvider();
    expect(() =>
      provider.handleRemoteClientMessage('device-1', {
        type: 'uiDialogAnswer',
        id: 'nothing',
        value: 'yes',
      }),
    ).not.toThrow();
  });

  it('gives a phone the status, the transcript and the open questions', async () => {
    const { provider } = resolveProvider();
    provider.setPiStatus({ kind: 'found', version: '1.5.2', path: '/pi' });
    const { broker } = ask(provider, { type: 'uiDialog', id: 'req-1', kind: 'select', question: 'Allow?', options: [] });
    // A question VS Code shows in its own dialog is a phone's to answer too.
    void broker.open({ type: 'uiDialog', id: 'req-2', kind: 'confirm', question: 'Sure?', options: [] });
    expect(provider.catchupStatus().map((message) => message.type)).toEqual(['piStatus']);
    expect(await provider.catchupMessages()).toEqual([{ role: 'user', content: 'hello' }]);
    expect(provider.catchupDialogs().map((message) => (message as UiDialogMessage).id)).toEqual([
      'req-1',
      'req-2',
    ]);
  });

  it('posts the host\'s messages to the phones as well as to the panel', () => {
    const { provider, postMessage } = resolveProvider();
    const channel = { post: vi.fn(), postTo: vi.fn(), agentEvent: vi.fn(), withdrawDialog: vi.fn(), resetSession: vi.fn() };
    provider.setPhoneChannel(channel);
    provider.postModelState({
      modelId: 'test',
      modelName: 'TestModel',
      provider: 'test',
      thinkingLevel: null,
      supportsImages: true,
    });
    expect(channel.post).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalled();
  });

  it('gives a phone the extension-UI state, even after the panel is ready', () => {
    const { provider, sendMessage } = resolveProvider();
    provider.postUiStatus('a-key', 'a text');
    provider.postUiTitle('a title');
    // The panel opens: its replay buffers are cleared, and the state itself
    // is not — a phone that joins later is shown the state (§6.3).
    sendMessage({ type: 'ready' });
    const status = provider.catchupStatus();
    expect(status.map((m) => m.type)).toContain('uiStatus');
    expect(status.map((m) => m.type)).toContain('uiTitle');
    const uiStatus = status.find((m) => m.type === 'uiStatus') as
      | { type: 'uiStatus'; key: string; text: string | null }
      | undefined;
    expect(uiStatus?.key).toBe('a-key');
    expect(uiStatus?.text).toBe('a text');
  });

  it('forgets the extension-UI state when the session is replaced', () => {
    const { provider } = resolveProvider();
    provider.postUiStatus('a-key', 'a text');
    provider.postSessionReset();
    expect(provider.catchupStatus().map((m) => m.type)).not.toContain('uiStatus');
  });

  it('gives the phones the pi events, batched by the hub', () => {
    const { provider } = resolveProvider();
    const channel = { post: vi.fn(), postTo: vi.fn(), agentEvent: vi.fn(), withdrawDialog: vi.fn(), resetSession: vi.fn() };
    provider.setPhoneChannel(channel);
    provider.postAgentEvent({ type: 'message_update' } as never);
    expect(channel.agentEvent).toHaveBeenCalledTimes(1);
  });
});

describe('WingmanViewProvider — the panel and the phones', () => {
  /** A provider whose panel has not said `ready` yet. */
  function resolveWithoutReady(): {
    provider: WingmanViewProvider;
    sendMessage: (msg: unknown) => void;
    channel: {
      post: ReturnType<typeof vi.fn>;
      agentEvent: ReturnType<typeof vi.fn>;
      withdrawDialog: ReturnType<typeof vi.fn>;
      resetSession: ReturnType<typeof vi.fn>;
    };
  } {
    const { view, sendMessage } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    const channel = { post: vi.fn(), postTo: vi.fn(), agentEvent: vi.fn(), withdrawDialog: vi.fn(), resetSession: vi.fn() };
    provider.setPhoneChannel(channel);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    return { provider, sendMessage, channel };
  }

  it('gives the phones the UI state even when the panel is not open', () => {
    const { provider, channel } = resolveWithoutReady();
    provider.postUiStatus('a-key', 'a text');
    provider.postUiTitle('a title');
    expect(channel.post).toHaveBeenCalledWith({ type: 'uiStatus', key: 'a-key', text: 'a text' });
    expect(channel.post).toHaveBeenCalledWith({ type: 'uiTitle', title: 'a title' });
  });

  it('does not replay the panel\'s state to the phones', () => {
    const { provider, sendMessage, channel } = resolveWithoutReady();
    provider.postUiStatus('a-key', 'a text');
    channel.post.mockClear();
    // The panel opens: what it missed is replayed to the panel alone — the
    // phones already have it, and a phone that was not there gets it from
    // the catch-up.
    sendMessage({ type: 'ready' });
    expect(channel.post).not.toHaveBeenCalled();
  });

  it('tells the phones of a replaced session once, through the hub\'s reset', () => {
    // The hub's reset tells every phone; the panel's own copy must not go
    // to the phones a second time.
    const { provider, sendMessage, channel } = resolveWithoutReady();
    sendMessage({ type: 'ready' });
    channel.post.mockClear();
    provider.postSessionReset();
    expect(channel.resetSession).toHaveBeenCalledTimes(1);
    expect(channel.post).not.toHaveBeenCalledWith({ type: 'sessionReset' });
  });

  it('tells the phones of a replaced session when the panel is not open', () => {
    const { provider, channel } = resolveWithoutReady();
    provider.postSessionReset();
    expect(channel.resetSession).toHaveBeenCalledTimes(1);
    expect(channel.post).not.toHaveBeenCalledWith({ type: 'sessionReset' });
  });
});

describe('WingmanViewProvider — the phones and a replaced session', () => {
  it('tells a live phone that the session was replaced, and catches it up again', async () => {
    // The whole path: the provider tells the hub that the session was
    // replaced, the hub tells the phone, and the phone — which asks for the
    // catch-up again — is given the new transcript.
    const { view, sendMessage } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    const sessions = new Map<string, FakePhoneSession>();
    const hub = new ViewHub({
      crypto: webcrypto as unknown as RemoteCrypto,
      room: 'room-1',
      version: '0.4.7',
      devices: {
        list: async () => [
          { id: 'device-1', name: 'a phone', pairedAt: 0, key: base64Encode(new Uint8Array(32).fill(7)) },
        ],
      } as unknown as DeviceStore,
      send: () => true,
      bridge: {
        catchupStatus: () => [],
        catchupMessages: async () => [{ role: 'user', content: 'the new session' }],
        catchupDialogs: () => [],
        handleRemoteClientMessage: () => undefined,
        setPhoneChannel: () => undefined,
      },
      sessionFactory: (options) => {
        const session = new FakePhoneSession(options);
        sessions.set(options.deviceId, session);
        return session;
      },
    });
    provider.setPhoneChannel(hub);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    sendMessage({ type: 'ready' });

    // The phone connects and is caught up.
    await hub.onFrame('device-1', 'x');
    const session = sessions.get('device-1');
    session?.greet();
    await hub.catchup('device-1');
    expect(session?.messages().map((m) => m.type)).toContain('sessionMessages');

    // The session is replaced.
    provider.postSessionReset();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The phone is told — once: it knows that it has to ask for the
    // catch-up again, and asks only once.
    expect(session?.messages().filter((m) => m.type === 'sessionReset')).toHaveLength(1);

    // And it is caught up again — with the new transcript.
    session?.sent.splice(0);
    await hub.catchup('device-1');
    const transcripts = session?.messages().filter((m) => m.type === 'sessionMessages') ?? [];
    expect(transcripts.length).toBe(1);
    expect((transcripts[0] as { messages: unknown[] }).messages).toEqual([
      { role: 'user', content: 'the new session' },
    ]);
  });
});

// ─── A long answer and the phones (remote-control.md §7.2) ────────────────────

describe('WingmanViewProvider — a long answer and the phones', () => {
  it('gives pi the whole answer, and every phone a note that fits one frame', async () => {
    // VS Code's own editor is not bounded: what the user wrote at the computer
    // goes to pi whole. The phones are told it was answered, with a record of
    // the answer the broker has already cut — never the whole text.
    const { view, sendMessage } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    const sessions = new Map<string, FakePhoneSession>();
    const key = base64Encode(new Uint8Array(32).fill(7));
    const hub = new ViewHub({
      crypto: webcrypto as unknown as RemoteCrypto,
      room: 'room-1',
      version: '0.5.0',
      devices: {
        list: async () => [
          { id: 'device-1', name: 'one phone', pairedAt: 0, key },
          { id: 'device-2', name: 'another phone', pairedAt: 0, key },
        ],
      } as unknown as DeviceStore,
      send: () => true,
      bridge: provider,
      sessionFactory: (options) => {
        const session = new FakePhoneSession(options);
        sessions.set(options.deviceId, session);
        return session;
      },
    });
    provider.setPhoneChannel(hub);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    sendMessage({ type: 'ready' });
    for (const device of ['device-1', 'device-2']) {
      await hub.onFrame(device, 'x');
      sessions.get(device)?.greet();
      await hub.catchup(device);
    }

    const broker = new DialogBroker();
    provider.setDialogBroker(broker);
    const card: UiDialogMessage = { type: 'uiDialog', id: 'ed', kind: 'editor', question: 'Edit', options: [], prefill: '' };
    const outcome = broker.open(card);
    provider.offerDialogToPhones(card);
    // Larger than a relay frame, in two-byte characters.
    const whole = 'ж'.repeat(RELAY_MAX_FRAME_BYTES);
    broker.settle('ed', { value: whole }, { place: 'native' });

    await expect(outcome).resolves.toMatchObject({ answer: { value: whole } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const device of ['device-1', 'device-2']) {
      const cancels = (sessions.get(device)?.messages() ?? []).filter((m) => m.type === 'uiDialogCancel');
      expect(cancels, device).toHaveLength(1);
      const note = cancels[0] as { answer?: { value?: string } };
      expect(note.answer?.value?.length, device).toBeLessThanOrEqual(SETTLED_NOTE_CHARS);
      expect(sizeOfJson(note), device).toBeLessThan(REMOTE_PART_BYTES);
    }

    // A phone whose answer came second is told with the same record.
    provider.handleRemoteClientMessage('device-2', { type: 'uiDialogAnswer', id: 'ed', value: 'mine' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const late = (sessions.get('device-2')?.messages() ?? []).filter(
      (m) => m.type === 'uiDialogCancel' && (m as { reason?: string }).reason === 'alreadyAnswered',
    );
    expect(late).toHaveLength(1);
    expect(sizeOfJson(late[0])).toBeLessThan(REMOTE_PART_BYTES);
  });
});

// ─── The audit of stage 3c ────────────────────────────────────────────────────

describe('WingmanViewProvider — each surface its own answer', () => {
  function withChannel() {
    const resolved = resolveProvider();
    const channel = {
      post: vi.fn(),
      postTo: vi.fn(),
      agentEvent: vi.fn(),
      withdrawDialog: vi.fn(),
      resetSession: vi.fn(),
    };
    resolved.provider.setPhoneChannel(channel);
    resolved.postMessage.mockClear();
    return { ...resolved, channel };
  }

  /** The messages of a type the panel was posted. */
  function panelMessages(postMessage: ReturnType<typeof vi.fn>, type: string): unknown[] {
    return postMessage.mock.calls.map((call) => call[0] as { type: string }).filter((m) => m.type === type);
  }

  it('answers a phone\'s prompt on that phone alone', async () => {
    const { provider, controller, channel, postMessage } = withChannel();
    provider.handleRemoteClientMessage('device-1', { type: 'sendPrompt', text: 'hello' });
    await flushMicrotasks();
    expect(controller.sendPrompt).toHaveBeenCalledWith('hello', undefined);
    expect(channel.postTo).toHaveBeenCalledWith('device-1', expect.objectContaining({ type: 'promptAccepted' }));
    // The panel is not told about a prompt it did not send.
    expect(panelMessages(postMessage, 'promptAccepted')).toHaveLength(0);
    expect(channel.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'promptAccepted' }));
  });

  it('refuses a phone\'s prompt on that phone, with no warning on the computer', async () => {
    const { provider, controller, channel, postMessage } = withChannel();
    controller.isStreaming = true;
    const warning = vi.spyOn(vscode.window, 'showWarningMessage');
    provider.handleRemoteClientMessage('device-1', { type: 'sendPrompt', text: 'hello' });
    await flushMicrotasks();
    expect(channel.postTo).toHaveBeenCalledWith('device-1', { type: 'promptRejected', reason: 'busy' });
    expect(panelMessages(postMessage, 'promptRejected')).toHaveLength(0);
    expect(warning).not.toHaveBeenCalled();
    warning.mockRestore();
  });

  it('answers the panel\'s prompt in the panel alone', async () => {
    const { sendMessage, channel, postMessage } = withChannel();
    sendMessage({ type: 'sendPrompt', text: 'hello' });
    await flushMicrotasks();
    expect(panelMessages(postMessage, 'promptAccepted')).toHaveLength(1);
    expect(channel.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'promptAccepted' }));
    expect(channel.postTo).not.toHaveBeenCalled();
  });

  it('gives the phones the session\'s status while the panel is closed', () => {
    const { view } = makeWebviewView();
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    const channel = { post: vi.fn(), postTo: vi.fn(), agentEvent: vi.fn(), withdrawDialog: vi.fn(), resetSession: vi.fn() };
    provider.setPhoneChannel(channel);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    // The panel has not said `ready`.
    provider.setPiStatus({ kind: 'found', version: '1.6.0', path: '/pi' });
    provider.postAgentStatus({ running: false, reason: 'pi exited' });
    provider.postModelState({ modelId: 'm', modelName: 'M', provider: 'p', thinkingLevel: null, supportsImages: false });
    provider.postChatConfig(true);
    const types = channel.post.mock.calls.map((call) => (call[0] as { type: string }).type);
    expect(types).toEqual(['piStatus', 'agentStatus', 'modelState', 'chatConfig']);
  });

  it('withdraws a card from the phones when it times out, panel or no panel', () => {
    const { provider, channel } = withChannel();
    const card: UiDialogMessage = { type: 'uiDialog', id: 'req-1', kind: 'select', question: 'Allow?', options: [] };
    const { broker } = ask(provider, card);
    provider.offerDialogToPhones(card);
    broker.expire('req-1');
    expect(channel.withdrawDialog).toHaveBeenCalledWith('req-1', undefined, 'timeout', undefined);
  });

  it('keeps the phones\' cards when the panel goes while Remote Control runs', () => {
    const { view, sendMessage } = makeWebviewView();
    let dispose: (() => void) | undefined;
    (view as unknown as { onDidDispose: (cb: () => void) => unknown }).onDidDispose = (cb) => {
      dispose = cb;
      return new vscode.Disposable(() => {});
    };
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    const channel = { post: vi.fn(), postTo: vi.fn(), agentEvent: vi.fn(), withdrawDialog: vi.fn(), resetSession: vi.fn() };
    provider.setPhoneChannel(channel);
    provider.resolveWebviewView(
      view,
      {} as vscode.WebviewViewResolveContext,
      { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => {}) },
    );
    sendMessage({ type: 'ready' });
    const card: UiDialogMessage = { type: 'uiDialog', id: 'req-1', kind: 'select', question: 'Allow?', options: [] };
    const { broker } = ask(provider, card);
    provider.offerDialogToPhones(card);
    dispose?.();
    // Losing one surface does not answer the question (§7.4): the phones keep it.
    expect(channel.withdrawDialog).not.toHaveBeenCalled();
    expect(broker.isOpen('req-1')).toBe(true);
  });

  it('does not withdraw the phones\' cards one by one when the session is replaced', () => {
    const { provider, channel } = withChannel();
    const card: UiDialogMessage = { type: 'uiDialog', id: 'req-1', kind: 'select', question: 'Allow?', options: [] };
    ask(provider, card);
    provider.offerDialogToPhones(card);
    provider.postSessionReset();
    // The hub's reset tells every phone that the whole session was replaced.
    expect(channel.resetSession).toHaveBeenCalledTimes(1);
    expect(channel.withdrawDialog).not.toHaveBeenCalled();
  });
});

describe('WingmanViewProvider — the echo of a prompt', () => {
  // pi reports every prompt it takes as a user message. The surface that
  // sent the prompt shows it the moment it sends it, so pi's echo goes to
  // every surface but that one (design doc §15.14).
  function withChannel() {
    const resolved = resolveProvider();
    const channel = {
      post: vi.fn(),
      postTo: vi.fn(),
      agentEvent: vi.fn(),
      withdrawDialog: vi.fn(),
      resetSession: vi.fn(),
    };
    resolved.provider.setPhoneChannel(channel);
    resolved.postMessage.mockClear();
    return { ...resolved, channel };
  }

  const userStart = { type: 'message_start', message: { role: 'user', content: 'hi', timestamp: 1 } };
  const userEnd = { type: 'message_end', message: { role: 'user', content: 'hi', timestamp: 1 } };
  const assistantStart = { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 2 } };

  /** The pi events the panel was posted, by type and role. */
  function panelEvents(postMessage: ReturnType<typeof vi.fn>): string[] {
    return postMessage.mock.calls
      .map((call) => call[0] as { type: string; event?: { type: string; message?: { role?: string } } })
      .filter((m) => m.type === 'agentEvent')
      .map((m) => `${m.event?.type}:${m.event?.message?.role ?? ''}`);
  }

  /** What the phones were given, with whom each event skipped. */
  function phoneEvents(channel: { agentEvent: ReturnType<typeof vi.fn> }): string[] {
    return channel.agentEvent.mock.calls.map((call) => {
      const event = call[0] as { type: string; message?: { role?: string } };
      const skip = (call[1] as { skipDevice?: string } | undefined)?.skipDevice;
      return `${event.type}:${event.message?.role ?? ''}${skip ? ` skip ${skip}` : ''}`;
    });
  }

  it('does not send the panel the echo of its own prompt — and sends it to the phones', async () => {
    const { provider, sendMessage, postMessage, channel } = withChannel();
    sendMessage({ type: 'sendPrompt', text: 'hi' });
    await flushMicrotasks();

    for (const event of [userStart, userEnd, assistantStart]) provider.postAgentEvent(event as never);

    expect(panelEvents(postMessage)).toEqual(['message_start:assistant']);
    expect(phoneEvents(channel)).toEqual(['message_start:user', 'message_end:user', 'message_start:assistant']);
  });

  it("sends the panel the echo of a phone's prompt — and not that phone", async () => {
    const { provider, postMessage, channel } = withChannel();
    provider.handleRemoteClientMessage('device-1', { type: 'sendPrompt', text: 'hi' });
    await flushMicrotasks();

    for (const event of [userStart, userEnd, assistantStart]) provider.postAgentEvent(event as never);

    expect(panelEvents(postMessage)).toEqual(['message_start:user', 'message_end:user', 'message_start:assistant']);
    expect(phoneEvents(channel)).toEqual([
      'message_start:user skip device-1',
      'message_end:user skip device-1',
      'message_start:assistant',
    ]);
  });

  it('sends every surface a user message no surface sent — a pi extension\'s', () => {
    const { provider, postMessage, channel } = withChannel();

    provider.postAgentEvent(userStart as never);

    expect(panelEvents(postMessage)).toEqual(['message_start:user']);
    expect(phoneEvents(channel)).toEqual(['message_start:user']);
  });

  it('waits for no echo of a prompt it refused', async () => {
    const { provider, controller, postMessage } = withChannel();
    controller.isStreaming = true;
    provider.handleRemoteClientMessage('device-1', { type: 'sendPrompt', text: 'hi' });
    await flushMicrotasks();
    controller.isStreaming = false;
    // The panel's own prompt, sent after the refusal.
    controller.sendPrompt.mockClear();

    provider.postAgentEvent(userStart as never);

    expect(panelEvents(postMessage)).toEqual(['message_start:user']);
  });

  it('waits for no echo of a prompt pi did not take', async () => {
    const { provider, controller, sendMessage, postMessage } = withChannel();
    controller.sendPrompt.mockRejectedValueOnce(new Error('pi refused'));
    const error = vi.spyOn(vscode.window, 'showErrorMessage').mockResolvedValue(undefined);
    sendMessage({ type: 'sendPrompt', text: 'hi' });
    await flushMicrotasks();
    await flushMicrotasks();

    provider.postAgentEvent(userStart as never);

    expect(panelEvents(postMessage)).toEqual(['message_start:user']);
    error.mockRestore();
  });

  it('waits for no echo past the end of a run — a command pi handles without one', async () => {
    const { provider, sendMessage, postMessage } = withChannel();
    sendMessage({ type: 'sendPrompt', text: '/an-extension-command' });
    await flushMicrotasks();

    provider.postAgentEvent({ type: 'agent_end', messages: [] } as never);
    provider.postAgentEvent(userStart as never);

    expect(panelEvents(postMessage)).toEqual(['agent_end:', 'message_start:user']);
  });
});

// ─── Push (stage 6) ───────────────────────────────────────────────────────────

describe('WingmanViewProvider — the moments of a push notification', () => {
  it('hears every question the broker opens, with its deadline', () => {
    const { provider } = resolveProvider();
    const broker = new DialogBroker();
    provider.setDialogBroker(broker);
    const moments: unknown[] = [];
    const listening = provider.onPushMoment((moment) => moments.push(moment));

    void broker.open({ ...QUESTION, id: 'q1' });
    void broker.open({ ...QUESTION, id: 'q2', expiresAt: 42 });
    listening.dispose();
    void broker.open({ ...QUESTION, id: 'q3' });

    expect(moments).toEqual([{ kind: 'question' }, { kind: 'question', expiresAt: 42 }]);
  });

  it('does not hear the questions of a broker it was given before', () => {
    const { provider } = resolveProvider();
    const old = new DialogBroker();
    provider.setDialogBroker(old);
    provider.setDialogBroker(new DialogBroker());
    const moments: unknown[] = [];
    provider.onPushMoment((moment) => moments.push(moment));
    void old.open({ ...QUESTION, id: 'q1' });
    expect(moments).toEqual([]);
  });

  it('hears a run that pi has finished for good', () => {
    const { provider } = resolveProvider();
    const moments: unknown[] = [];
    provider.onPushMoment((moment) => moments.push(moment));
    provider.postAgentEvent({ type: 'agent_end' } as never);
    provider.postAgentEvent({ type: 'agent_settled' } as never);
    expect(moments).toEqual([{ kind: 'finished' }]);
  });

  it('goes on when a listener throws', () => {
    const { provider } = resolveProvider();
    const moments: unknown[] = [];
    provider.onPushMoment(() => {
      throw new Error('push broke');
    });
    provider.onPushMoment((moment) => moments.push(moment));
    provider.postAgentEvent({ type: 'agent_settled' } as never);
    expect(moments).toEqual([{ kind: 'finished' }]);
  });
});

// ─── The questions waiting (remote-kit-adoption.md §4) ────────────────────────

describe('WingmanViewProvider — how many questions wait, for the phones', () => {
  it("counts the broker's open questions, and says when the number changes", () => {
    const { provider } = resolveProvider();
    expect(provider.waitingQuestions()).toBe(0);
    const broker = new DialogBroker();
    provider.setDialogBroker(broker);
    const heard: number[] = [];
    const listening = provider.onQuestionsChanged(() => heard.push(provider.waitingQuestions()));

    void broker.open({ ...QUESTION, id: 'q1' });
    void broker.open({ ...QUESTION, id: 'q2' });
    broker.settle('q1', { value: 'a' }, { place: 'panel' });
    listening.dispose();
    broker.expire('q2');

    // Opened, opened, answered — and nothing once the listener stopped.
    expect(heard).toEqual([1, 2, 1]);
    expect(provider.waitingQuestions()).toBe(0);
  });

  it('does not hear the questions of a broker it was given before', () => {
    const { provider } = resolveProvider();
    const old = new DialogBroker();
    provider.setDialogBroker(old);
    provider.setDialogBroker(new DialogBroker());
    let heard = 0;
    provider.onQuestionsChanged(() => (heard += 1));
    void old.open({ ...QUESTION, id: 'q1' });
    expect(heard).toBe(0);
    expect(provider.waitingQuestions()).toBe(0);
  });

  it('says the number may have changed when it is given another broker', () => {
    const { provider } = resolveProvider();
    const old = new DialogBroker();
    provider.setDialogBroker(old);
    void old.open({ ...QUESTION, id: 'q1' });
    const heard: number[] = [];
    provider.onQuestionsChanged(() => heard.push(provider.waitingQuestions()));

    provider.setDialogBroker(new DialogBroker());

    expect(heard).toEqual([0]);
  });

  it('goes on when a listener throws', () => {
    const { provider } = resolveProvider();
    const broker = new DialogBroker();
    provider.setDialogBroker(broker);
    let heard = 0;
    provider.onQuestionsChanged(() => {
      throw new Error('badge broke');
    });
    provider.onQuestionsChanged(() => (heard += 1));
    void broker.open({ ...QUESTION, id: 'q1' });
    expect(heard).toBe(1);
    expect(broker.isOpen('q1')).toBe(true);
  });

  it("gives a phone's session the number through the hub, and tells it of every change", async () => {
    const provider = new WingmanViewProvider(vscode.Uri.parse('vscode-resource://ext'));
    provider.setController(makeController() as unknown as AgentController);
    const broker = new DialogBroker();
    provider.setDialogBroker(broker);
    const sessions = new Map<string, FakePhoneSession>();
    const hub = new ViewHub({
      crypto: webcrypto as unknown as RemoteCrypto,
      room: 'room-1',
      version: '0.5.5',
      devices: {
        list: async () => [
          { id: 'device-1', name: 'a phone', pairedAt: 0, key: base64Encode(new Uint8Array(32).fill(7)) },
        ],
      } as unknown as DeviceStore,
      send: () => true,
      bridge: provider,
      sessionFactory: (options) => {
        const session = new FakePhoneSession(options);
        sessions.set(options.deviceId, session);
        return session;
      },
    });
    provider.setPhoneChannel(hub);
    await hub.onFrame('device-1', 'x');
    const session = sessions.get('device-1')!;

    void broker.open({ ...QUESTION, id: 'q1' });
    broker.settle('q1', { cancelled: true }, { place: 'phone', deviceId: 'device-1' });
    expect(session.questionCounts).toEqual([1, 0]);

    hub.dispose();
    void broker.open({ ...QUESTION, id: 'q2' });
    expect(session.questionCounts).toEqual([1, 0]);
  });
});
