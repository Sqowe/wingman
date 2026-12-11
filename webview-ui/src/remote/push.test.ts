/**
 * The phone's notifications, against a loader and a browser made by hand.
 *
 * The computer is the one record of "on": the tap subscribes with nothing
 * before it, the turn-off is the computer's to confirm, and the start renews
 * the browser's copy only while the computer holds one.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { base64UrlEncode, type RoomInfo, type WingmanLoaderApi } from '@sqowe/remote-protocol';
import {
  PUSH_ANSWER_WAIT_MS,
  PUSH_RETRY_BASE_MS,
  PUSH_RETRY_CAP_MS,
  browserPushPlatform,
  PushController,
  type PushManagerLike,
  type PushPlatform,
  type PushSubscriptionLike,
} from './push';

/** A VAPID public key: 65 bytes, an uncompressed point. */
function key(fill: number): { text: string; bytes: Uint8Array } {
  const bytes = new Uint8Array(65).fill(fill);
  bytes[0] = 0x04;
  return { text: base64UrlEncode(bytes), bytes };
}
const KEY = key(1);
const NEW_KEY = key(2);

function fakeLoader(rooms: RoomInfo[] = [{ room: 'r1', name: 'one', state: 'ready' }]) {
  let current = rooms;
  let connection: { kind: string } = { kind: 'online' };
  const connectionListeners = new Set<(state: { kind: string }) => void>();
  const sent: Array<{ room: string; message: Record<string, unknown> }> = [];
  const otherListeners = new Set<(room: string, message: Record<string, unknown>) => void>();
  const roomListeners = new Set<(rooms: readonly RoomInfo[]) => void>();
  let sendOk = true;
  /** The number of the latest request of each kind — the host echoes it. */
  const lastRef = new Map<string, number>();
  /** How the computer answers a turn-off — `undefined` for not at all. */
  let offAnswer: Record<string, unknown> | undefined = { t: 'pushStatus', publicKey: KEY.text, subscribed: false };
  const api = {
    apiVersion: 1,
    loaderVersion: '1',
    uiHash: 'h',
    connection: () => connection,
    onConnection: (listener: (state: { kind: string }) => void) => {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
    rooms: () => current,
    onRooms: (listener: (rooms: readonly RoomInfo[]) => void) => {
      roomListeners.add(listener);
      return () => roomListeners.delete(listener);
    },
    openRoomId: () => 'r1',
    openRoom: () => undefined,
    onHostMessages: () => () => undefined,
    onOther: (listener: (room: string, message: Record<string, unknown>) => void) => {
      otherListeners.add(listener);
      return () => otherListeners.delete(listener);
    },
    sendClient: async () => true,
    sendInner: async (room: string, message: Record<string, unknown>) => {
      sent.push({ room, message });
      if (sendOk && typeof message['ref'] === 'number') lastRef.set(String(message['t']), message['ref']);
      // The computer answers a turn-off, the way the host does — with its number.
      if (sendOk && message['t'] === 'pushUnsubscribe' && offAnswer) {
        const answer = { ...offAnswer, ref: message['ref'] };
        setTimeout(() => {
          for (const listener of otherListeners) listener(room, answer);
        }, 0);
      }
      return sendOk;
    },
    forget: async () => undefined,
  } as unknown as WingmanLoaderApi;
  return {
    api,
    sent,
    /**
     * The computer answers — by default the latest question, with its number,
     * the way the host does. `to` names another request kind to answer.
     */
    answer: (message: Record<string, unknown>, to: string = 'pushQuery') => {
      const ref = lastRef.get(to);
      const answer = 'ref' in message || ref === undefined ? message : { ...message, ref };
      for (const listener of otherListeners) listener('r1', answer);
    },
    refOf: (kind: string) => lastRef.get(kind),
    /** Deliver a message exactly as it is — no number added. */
    raw: (message: Record<string, unknown>) => {
      for (const listener of otherListeners) listener('r1', message);
    },
    setRooms: (next: RoomInfo[]) => {
      current = next;
      for (const listener of roomListeners) listener(next);
    },
    failSends: () => {
      sendOk = false;
    },
    passSends: () => {
      sendOk = true;
    },
    /** How the computer answers the next turn-offs — `undefined` for silence. */
    answerTurnOffWith: (answer: Record<string, unknown> | undefined) => {
      offAnswer = answer;
    },
    setConnection: (kind: string) => {
      connection = { kind };
      for (const listener of connectionListeners) listener(connection);
    },
    listeners: () => otherListeners.size + roomListeners.size + connectionListeners.size,
  };
}

/** How the next `unsubscribe()` goes — the browser may refuse to let go. */
let unsubscribeBehaviour: 'ok' | 'false' | 'throw' = 'ok';

function fakeSubscription(endpoint: string, keyBytes: Uint8Array | undefined, onGone: () => void) {
  const subscription: PushSubscriptionLike & { unsubscribed: boolean } = {
    endpoint,
    unsubscribed: false,
    ...(keyBytes ? { options: { applicationServerKey: keyBytes.slice().buffer } } : {}),
    toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => {
      if (unsubscribeBehaviour === 'throw') throw new Error('the browser refused');
      if (unsubscribeBehaviour === 'false') return false;
      subscription.unsubscribed = true;
      onGone();
      return true;
    },
  };
  return subscription;
}

function fakeBrowser(options: {
  permission?: 'default' | 'granted' | 'denied';
  support?: ReturnType<PushPlatform['support']>;
  existingKey?: Uint8Array;
  manager?: () => Promise<PushManagerLike | undefined>;
} = {}) {
  let permission = options.permission ?? 'default';
  let current: (PushSubscriptionLike & { unsubscribed: boolean }) | null = null;
  let counter = 0;
  const calls: string[] = [];
  let refuse: string | undefined;
  const manager: PushManagerLike = {
    getSubscription: async () => current,
    subscribe: vi.fn(async ({ applicationServerKey }) => {
      calls.push('subscribe');
      if (refuse) {
        const err = new Error('refused');
        err.name = refuse;
        throw err;
      }
      if (current) {
        const err = new Error('another key');
        err.name = 'InvalidStateError';
        throw err;
      }
      permission = 'granted';
      current = fakeSubscription(
        `https://fcm.googleapis.com/fcm/send/${++counter}`,
        applicationServerKey,
        () => {
          current = null;
        },
      );
      return current;
    }),
  };
  if (options.existingKey) {
    current = fakeSubscription('https://fcm.googleapis.com/fcm/send/old', options.existingKey, () => {
      current = null;
    });
  }
  const platform: PushPlatform = {
    support: () => options.support ?? 'available',
    permission: () => permission,
    pushManager: options.manager ?? (async () => manager),
  };
  return {
    platform,
    manager,
    calls,
    current: () => current,
    refuseWith: (name: string | undefined) => {
      refuse = name;
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

let controller: PushController | undefined;
afterEach(() => {
  controller?.stop();
  controller = undefined;
  unsubscribeBehaviour = 'ok';
  vi.unstubAllGlobals();
});

function startWith(loader = fakeLoader(), browser = fakeBrowser()) {
  controller = new PushController(loader.api, browser.platform);
  controller.start();
  return { loader, browser, controller };
}

describe('PushController — asking the computer', () => {
  it('asks the open window how push stands, and shows what it says', async () => {
    const { loader, controller } = startWith();
    await settle();
    expect(loader.sent).toEqual([{ room: 'r1', message: { t: 'pushQuery', ref: expect.any(Number) } }]);
    expect(controller.view()).toEqual({ kind: 'checking' });

    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
    await settle();
    expect(controller.view()).toEqual({ kind: 'on' });
  });

  it('lets an answer to a question already answered go — it says nothing newer', async () => {
    const { loader, controller } = startWith();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    // The same question answered again, later.
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
    await settle();
    expect(controller.view()).toEqual({ kind: 'off' });
  });

  it('asks a window that becomes ready, when there was none', async () => {
    const { loader } = startWith(fakeLoader([]));
    await settle();
    expect(loader.sent).toEqual([]);
    loader.setRooms([{ room: 'r2', state: 'ready' }]);
    await settle();
    expect(loader.sent).toEqual([{ room: 'r2', message: { t: 'pushQuery', ref: expect.any(Number) } }]);
  });

  it('ignores what is not a push status, or does not read as one', async () => {
    const { loader, controller } = startWith();
    loader.answer({ t: 'somethingElse' });
    loader.answer({ t: 'pushStatus', subscribed: 'yes' });
    await settle();
    expect(controller.view()).toEqual({ kind: 'checking' });
  });

  it('says when the computer cannot send', async () => {
    const { loader, controller } = startWith();
    loader.answer({ t: 'pushStatus', subscribed: false, problem: 'unavailable' });
    await settle();
    expect(controller.view()).toMatchObject({ kind: 'unavailable', message: /cannot send/ });
  });

  it("says when the browser's push service is not one the computer sends to", async () => {
    const { loader, controller } = startWith();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false, problem: 'unsupported-service' });
    await settle();
    expect(controller.view()).toMatchObject({ kind: 'unavailable', message: /push service/ });
  });

  it('lets a status without a request number go — it answers nothing this phone asked', async () => {
    const { loader, controller } = startWith();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    // Delivered as the host would — but with no number.
    loader.raw({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
    await settle();
    expect(controller.view()).toEqual({ kind: 'off' });
  });

  it('asks again when the connection comes back, the room list unchanged', async () => {
    const loader = fakeLoader();
    loader.failSends();
    startWith(loader);
    await settle();
    loader.passSends();
    loader.setConnection('reconnecting');
    loader.setConnection('online');
    await settle();
    expect(loader.sent.map((s) => s.message['t'])).toEqual(['pushQuery', 'pushQuery']);
  });

  it('asks again after a growing pause when the question could not be sent', async () => {
    vi.useFakeTimers();
    try {
      const loader = fakeLoader();
      loader.failSends();
      startWith(loader);
      await vi.advanceTimersByTimeAsync(0);
      expect(loader.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(PUSH_RETRY_BASE_MS - 1);
      expect(loader.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(loader.sent).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(PUSH_RETRY_BASE_MS);
      expect(loader.sent).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(PUSH_RETRY_BASE_MS);
      expect(loader.sent).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes an answer during the pause as the answer — no more questions, one renewal', async () => {
    vi.useFakeTimers();
    try {
      const loader = fakeLoader();
      const browser = fakeBrowser({ permission: 'granted', existingKey: KEY.bytes });
      startWith(loader, browser);
      await vi.advanceTimersByTimeAsync(PUSH_ANSWER_WAIT_MS + 1);
      expect(loader.sent.map((m) => m.message['t'])).toEqual(['pushQuery']);

      loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
      await vi.advanceTimersByTimeAsync(PUSH_RETRY_CAP_MS * 2);

      expect(loader.sent.map((m) => m.message['t'])).toEqual(['pushQuery', 'pushSubscribe']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a question that rejects like one that was not sent', async () => {
    vi.useFakeTimers();
    try {
      const loader = fakeLoader();
      let first = true;
      const send = loader.api.sendInner;
      (loader.api as { sendInner: WingmanLoaderApi['sendInner'] }).sendInner = async (room, message) => {
        if (first) {
          first = false;
          throw new Error('the session broke');
        }
        return send(room, message);
      };
      startWith(loader);
      await vi.advanceTimersByTimeAsync(PUSH_RETRY_BASE_MS);
      expect(loader.sent.map((s) => s.message['t'])).toEqual(['pushQuery']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PushController — turning it on', () => {
  it("subscribes from the tap, with the computer's key, and gives the subscription", async () => {
    const { loader, browser, controller } = startWith();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();

    const turning = controller.turnOn();
    // Called inside the tap: nothing awaited before it.
    expect(browser.manager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: KEY.bytes,
    });
    await turning;

    expect(loader.sent.at(-1)?.message).toEqual({
      t: 'pushSubscribe',
      ref: expect.any(Number),
      subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/1', keys: { p256dh: 'p', auth: 'a' } },
      vapidPublicKey: KEY.text,
    });
    // On once the computer says so — in its answer to the subscribe.
    expect(controller.view()).toEqual({ kind: 'off' });
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true }, 'pushSubscribe');
    await settle();
    expect(controller.view()).toEqual({ kind: 'on' });
  });

  it('says so when the user does not allow it', async () => {
    const browser = fakeBrowser();
    const { loader, controller } = startWith(fakeLoader(), browser);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    browser.refuseWith('NotAllowedError');
    await controller.turnOn();
    expect(controller.view()).toEqual({ kind: 'off', message: 'Notifications were not allowed.' });
    expect(loader.sent.some((s) => s.message['t'] === 'pushSubscribe')).toBe(false);
  });

  it('replaces a subscription the browser holds for another key', async () => {
    const browser = fakeBrowser({ existingKey: NEW_KEY.bytes });
    const { loader, controller } = startWith(fakeLoader(), browser);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    await controller.turnOn();
    expect(browser.calls).toEqual(['subscribe', 'subscribe']);
    expect(browser.current()?.endpoint).toBe('https://fcm.googleapis.com/fcm/send/1');
  });

  it('takes the failure of the tap\'s subscribe in hand at once, before earlier work is done', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const browser = fakeBrowser({ permission: 'granted', existingKey: NEW_KEY.bytes });
      // The start's renewal is held at the browser.
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const look = browser.manager.getSubscription.bind(browser.manager);
      let first = true;
      browser.manager.getSubscription = async () => {
        if (first) {
          first = false;
          await held;
        }
        return look();
      };
      const loader = fakeLoader();
      const { controller } = startWith(loader, browser);
      loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
      await settle();

      // The tap's subscribe fails at once (another key is in the way) and
      // waits for the renewal — for longer than a macrotask.
      const turning = controller.turnOn();
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      await turning;
      await settle();

      expect(unhandled).toEqual([]);
      expect(loader.sent.at(-1)?.message['t']).toBe('pushSubscribe');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('times out a stuck subscribe send and lets the user retry', async () => {
    const loader = fakeLoader();
    const { controller } = startWith(loader);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    vi.useFakeTimers();
    try {
      const send = loader.api.sendInner;
      let block = true;
      (loader.api as { sendInner: WingmanLoaderApi['sendInner'] }).sendInner = (room, message) => {
        if (block && message['t'] === 'pushSubscribe') {
          return new Promise<boolean>(() => undefined);
        }
        return send(room, message);
      };
      const turning = controller.turnOn();
      let finished = false;
      void turning.then(() => {
        finished = true;
      });
      await vi.advanceTimersByTimeAsync(PUSH_ANSWER_WAIT_MS + 1);
      expect(finished).toBe(true);
      await turning;
      expect(controller.view()).toMatchObject({ kind: 'off', message: /Not sent/ });

      block = false;
      const retry = controller.turnOn();
      await vi.advanceTimersByTimeAsync(0);
      await retry;
      expect(loader.refOf('pushSubscribe')).toEqual(expect.any(Number));
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes a subscribe answer even while its send is still pending', async () => {
    const loader = fakeLoader();
    const { controller } = startWith(loader);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    const send = loader.api.sendInner;
    let subscribeRef: number | undefined;
    (loader.api as { sendInner: WingmanLoaderApi['sendInner'] }).sendInner = (room, message) => {
      if (message['t'] === 'pushSubscribe') {
        subscribeRef = message['ref'] as number;
        return new Promise<boolean>(() => undefined);
      }
      return send(room, message);
    };
    const turning = controller.turnOn();
    let finished = false;
    void turning.then(() => {
      finished = true;
    });
    await settle();
    expect(subscribeRef).toEqual(expect.any(Number));
    loader.raw({ t: 'pushStatus', ref: subscribeRef, publicKey: KEY.text, subscribed: true });
    await settle();
    expect(finished).toBe(true);
    await turning;
    expect(controller.view()).toEqual({ kind: 'on' });
  });

  it('ignores a second tap while the first is under way', async () => {
    const { loader, browser, controller } = startWith();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    await Promise.all([controller.turnOn(), controller.turnOn()]);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true }, 'pushSubscribe');
    await settle();
    expect(browser.manager.subscribe).toHaveBeenCalledTimes(1);
    expect(controller.view()).toEqual({ kind: 'on' });
  });

  it('is not ready before the computer has answered', async () => {
    const { browser, controller } = startWith();
    await settle();
    await controller.turnOn();
    expect(browser.manager.subscribe).not.toHaveBeenCalled();
  });

  it('says when the subscription did not reach the computer', async () => {
    const loader = fakeLoader();
    const { controller } = startWith(loader);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    loader.failSends();
    await controller.turnOn();
    expect(controller.view()).toEqual({
      kind: 'off',
      message: 'Not sent — the phone is not connected to the computer.',
    });
  });
});

describe('PushController — turning it off', () => {
  async function on(): Promise<ReturnType<typeof startWith>> {
    const started = startWith();
    started.loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    await started.controller.turnOn();
    started.loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true }, 'pushSubscribe');
    await settle();
    return started;
  }

  it("tells the computer to drop this phone's subscription, whichever it is, and lets the browser's go once it has", async () => {
    const { loader, browser, controller } = await on();
    await controller.turnOff();
    expect(loader.sent.at(-1)?.message).toEqual({ t: 'pushUnsubscribe', ref: expect.any(Number) });
    expect(controller.view()).toEqual({ kind: 'off' });
    expect(browser.current()).toBeNull();
  });

  it("keeps the browser's copy when the computer kept its subscription — and says so", async () => {
    const { loader, browser, controller } = await on();
    loader.answerTurnOffWith({ t: 'pushStatus', publicKey: KEY.text, subscribed: true, problem: 'refused' });
    await controller.turnOff();
    expect(browser.current()).not.toBeNull();
    expect(controller.view()).toMatchObject({ kind: 'on', message: /could not turn notifications off/ });
  });

  it.each([
    ['its store failed', { subscribed: false, problem: 'unavailable' }],
    ['it refused', { subscribed: false, problem: 'refused' }],
  ])("keeps the browser's copy, and shows on with a retry, when the computer's answer is not a clean no (%s)", async (_why, answer) => {
    const { loader, browser, controller } = await on();
    loader.answerTurnOffWith({ t: 'pushStatus', publicKey: KEY.text, ...answer });
    const asked = loader.sent.filter((m) => m.message['t'] === 'pushQuery').length;
    await controller.turnOff();
    await settle();
    expect(browser.current()).not.toBeNull();
    // Still on — the Turn off button stays — with the turn-off's own word.
    expect(controller.view()).toEqual({
      kind: 'on',
      message: 'The computer could not turn notifications off. Try again.',
    });
    const queries = (): number => loader.sent.filter((m) => m.message['t'] === 'pushQuery').length;
    if (answer.problem === 'unavailable') {
      // What the computer holds is unknown: it is asked, and its answer is
      // shown — with the turn-off's word still there.
      expect(queries()).toBe(asked + 1);
      loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
      await settle();
    } else {
      // Refused: nothing more is asked.
      expect(queries()).toBe(asked);
    }
    await settle();
    expect(controller.view()).toEqual({
      kind: 'on',
      message: 'The computer could not turn notifications off. Try again.',
    });
  });

  it('clears a retained failure when a newer answer confirms notifications are off', async () => {
    const { loader, controller } = await on();
    loader.answerTurnOffWith({
      t: 'pushStatus',
      publicKey: KEY.text,
      subscribed: false,
      problem: 'unavailable',
    });
    await controller.turnOff();
    expect(controller.view()).toMatchObject({ kind: 'on', message: /could not turn notifications off/ });

    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();

    expect(controller.view()).toEqual({ kind: 'off' });
  });

  it("keeps the browser's copy when the computer does not answer, and asks it", async () => {
    // Set up with real timers — `on()` waits with them — and only then fake.
    const { loader, browser, controller } = await on();
    vi.useFakeTimers();
    try {
      loader.answerTurnOffWith(undefined);
      const before = loader.sent.filter((m) => m.message['t'] === 'pushQuery').length;
      const turning = controller.turnOff();
      await vi.advanceTimersByTimeAsync(PUSH_ANSWER_WAIT_MS + 10);
      await turning;
      expect(browser.current()).not.toBeNull();
      expect(controller.view()).toMatchObject({ kind: 'on', message: /did not answer/ });
      expect(loader.sent.filter((m) => m.message['t'] === 'pushQuery').length).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out when sending never answers, leaves busy, and can retry', async () => {
    const { loader, browser, controller } = await on();
    vi.useFakeTimers();
    try {
      const send = loader.api.sendInner;
      let block = true;
      (loader.api as { sendInner: WingmanLoaderApi['sendInner'] }).sendInner = (room, message) => {
        if (block && message['t'] === 'pushUnsubscribe') {
          return new Promise<boolean>(() => undefined);
        }
        return send(room, message);
      };
      const turning = controller.turnOff();
      let finished = false;
      void turning.then(() => {
        finished = true;
      });
      await vi.advanceTimersByTimeAsync(PUSH_ANSWER_WAIT_MS + 1);
      expect(finished).toBe(true);
      await turning;
      expect(controller.view()).toMatchObject({ kind: 'on', message: /did not answer/ });
      expect(browser.current()).not.toBeNull();

      block = false;
      const retry = controller.turnOff();
      await vi.advanceTimersByTimeAsync(0);
      await retry;
      expect(controller.view()).toEqual({ kind: 'off' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes the computer\'s confirmation even while its send is still pending', async () => {
    const { loader, browser, controller } = await on();
    const send = loader.api.sendInner;
    let offRef: number | undefined;
    (loader.api as { sendInner: WingmanLoaderApi['sendInner'] }).sendInner = (room, message) => {
      if (message['t'] === 'pushUnsubscribe') {
        offRef = message['ref'] as number;
        return new Promise<boolean>(() => undefined);
      }
      return send(room, message);
    };
    const turning = controller.turnOff();
    let finished = false;
    void turning.then(() => {
      finished = true;
    });
    await settle();
    expect(offRef).toEqual(expect.any(Number));
    loader.raw({ t: 'pushStatus', ref: offRef, publicKey: KEY.text, subscribed: false });
    await settle();
    expect(finished).toBe(true);
    await turning;
    expect(controller.view()).toEqual({ kind: 'off' });
    expect(browser.current()).toBeNull();
  });

  it('stays on, says so, and tries again from the button when the computer could not be told', async () => {
    const { loader, browser, controller } = await on();
    loader.failSends();
    await controller.turnOff();
    expect(controller.view()).toMatchObject({ kind: 'on', message: /Not sent.*Try again/ });
    // The browser's copy is kept: the computer still sends to it.
    expect(browser.current()).not.toBeNull();

    loader.passSends();
    await controller.turnOff();
    expect(loader.sent.at(-1)?.message).toEqual({ t: 'pushUnsubscribe', ref: expect.any(Number) });
    expect(controller.view()).toEqual({ kind: 'off' });
  });

  it('says so when no window is ready to be told', async () => {
    const { loader, controller } = await on();
    loader.setRooms([]);
    await controller.turnOff();
    expect(controller.view()).toMatchObject({ kind: 'on', message: /Not sent/ });
  });

  it.each(['false', 'throw'] as const)(
    "is done once the computer has heard, whatever the browser's unsubscribe answers (%s)",
    async (behaviour) => {
      const { loader, controller } = await on();
      unsubscribeBehaviour = behaviour;
      await controller.turnOff();
      expect(loader.sent.at(-1)?.message).toEqual({ t: 'pushUnsubscribe', ref: expect.any(Number) });
      expect(controller.view()).toEqual({ kind: 'off' });
    },
  );

  it('a leftover copy in the browser does not turn them back on at the next start', async () => {
    const browser = fakeBrowser({ permission: 'granted', existingKey: KEY.bytes });
    const loader = fakeLoader();
    startWith(loader, browser);
    // The computer holds nothing: the browser's leftover is not the user's wish.
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    expect(browser.manager.subscribe).not.toHaveBeenCalled();
    expect(loader.sent.some((s) => s.message['t'] === 'pushSubscribe')).toBe(false);
  });
});

describe('PushController — every start, while the computer holds a subscription', () => {
  it('gives the computer the subscription the browser holds, without a tap', async () => {
    const browser = fakeBrowser({ permission: 'granted', existingKey: KEY.bytes });
    const { loader, controller } = startWith(fakeLoader(), browser);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
    await settle();
    expect(browser.manager.subscribe).not.toHaveBeenCalled();
    expect(loader.sent.at(-1)?.message).toMatchObject({
      t: 'pushSubscribe',
      subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/old' },
      vapidPublicKey: KEY.text,
    });
    expect(controller.view()).toEqual({ kind: 'on' });
  });

  it('makes one again, quietly, for a new key', async () => {
    const browser = fakeBrowser({ permission: 'granted', existingKey: KEY.bytes });
    const { loader } = startWith(fakeLoader(), browser);
    loader.answer({ t: 'pushStatus', publicKey: NEW_KEY.text, subscribed: true });
    await settle();
    expect(browser.manager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: NEW_KEY.bytes,
    });
    expect(loader.sent.at(-1)?.message).toMatchObject({ vapidPublicKey: NEW_KEY.text });
  });

  it('makes one again when the browser dropped it', async () => {
    const browser = fakeBrowser({ permission: 'granted' });
    const { loader } = startWith(fakeLoader(), browser);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
    await settle();
    expect(browser.manager.subscribe).toHaveBeenCalledTimes(1);
    expect(loader.sent.at(-1)?.message['t']).toBe('pushSubscribe');
  });

  it('lets a renewal authorized by an older answer stand down when a newer answer says off', async () => {
    const browser = fakeBrowser({ permission: 'granted', existingKey: KEY.bytes });
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const looking = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const look = browser.manager.getSubscription.bind(browser.manager);
    let first = true;
    browser.manager.getSubscription = async () => {
      if (first) {
        first = false;
        entered();
        await held;
      }
      return look();
    };
    const loader = fakeLoader();
    const { controller } = startWith(loader, browser);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
    await looking;

    // A reconnect brings a newer answer: the computer no longer holds a
    // subscription. The renewal authorized by the older answer must stop.
    loader.setConnection('reconnecting');
    loader.setConnection('online');
    await settle();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    release();
    await settle();

    expect(loader.sent.some((m) => m.message['t'] === 'pushSubscribe')).toBe(false);
    expect(controller.view()).toEqual({ kind: 'off' });
  });

  it('does nothing quietly while the permission has not been given', async () => {
    const browser = fakeBrowser({ permission: 'default', existingKey: KEY.bytes });
    const { loader } = startWith(fakeLoader(), browser);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
    await settle();
    expect(loader.sent.some((s) => s.message['t'] === 'pushSubscribe')).toBe(false);
  });

  it('times out a stuck renewal so a later turn-off can finish', async () => {
    vi.useFakeTimers();
    try {
      const browser = fakeBrowser({ permission: 'granted', existingKey: KEY.bytes });
      const loader = fakeLoader();
      const send = loader.api.sendInner;
      let block = true;
      (loader.api as { sendInner: WingmanLoaderApi['sendInner'] }).sendInner = (room, message) => {
        if (block && message['t'] === 'pushSubscribe') {
          return new Promise<boolean>(() => undefined);
        }
        return send(room, message);
      };
      const { controller } = startWith(loader, browser);
      await vi.advanceTimersByTimeAsync(0);
      loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
      await vi.advanceTimersByTimeAsync(PUSH_ANSWER_WAIT_MS + 1);

      block = false;
      const turning = controller.turnOff();
      let finished = false;
      void turning.then(() => {
        finished = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(finished).toBe(true);
      await turning;
      expect(controller.view()).toEqual({ kind: 'off' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a renewal begun before a tap stand down — the tap decides', async () => {
    const browser = fakeBrowser({ permission: 'granted', existingKey: KEY.bytes });
    // The renewal is held at the browser.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const look = browser.manager.getSubscription.bind(browser.manager);
    let first = true;
    browser.manager.getSubscription = async () => {
      if (first) {
        first = false;
        await held;
      }
      return look();
    };
    const loader = fakeLoader();
    const { controller } = startWith(loader, browser);
    await settle();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
    await settle();

    const turning = controller.turnOff();
    release();
    await turning;
    await settle();

    expect(loader.sent.map((m) => m.message['t'])).toEqual(['pushQuery', 'pushUnsubscribe']);
    expect(controller.view()).toEqual({ kind: 'off' });
  });
});

describe('PushController — what the browser allows', () => {
  it('says an iPhone tab needs the Home Screen app, and asks nothing', async () => {
    const { loader, controller } = startWith(fakeLoader(), fakeBrowser({ support: 'needs-home-screen' }));
    await settle();
    expect(controller.view()).toEqual({ kind: 'needs-home-screen' });
    expect(loader.sent).toEqual([]);
  });

  it('says a browser without push has none', async () => {
    const { controller } = startWith(fakeLoader(), fakeBrowser({ support: 'unsupported' }));
    expect(controller.view()).toEqual({ kind: 'unsupported' });
  });

  it('says notifications are blocked once the user has said no', async () => {
    const { loader, controller } = startWith(fakeLoader(), fakeBrowser({ permission: 'denied' }));
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    expect(controller.view()).toEqual({ kind: 'blocked' });
  });

  it('shows checking while the push manager is looked for — the button is not offered yet', async () => {
    let resolve!: (manager: PushManagerLike | undefined) => void;
    const browser = fakeBrowser({ manager: () => new Promise((r) => (resolve = r)) });
    const loader = fakeLoader();
    const { controller } = startWith(loader, browser);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    expect(controller.view()).toEqual({ kind: 'checking' });
    resolve(browser.manager);
    await settle();
    expect(controller.view()).toEqual({ kind: 'off' });
  });

  it.each([
    ['there is none', async () => undefined],
    ['looking for it fails', async () => Promise.reject(new Error('no worker'))],
  ])('says so when %s', async (_what, manager) => {
    const loader = fakeLoader();
    const { controller } = startWith(loader, fakeBrowser({ manager }));
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    expect(controller.view()).toMatchObject({ kind: 'unavailable', message: /Reload/ });
  });
});

describe('PushController — started again', () => {
  it('works after a stop and a start — React runs effects twice in development', async () => {
    const loader = fakeLoader();
    const { controller } = startWith(loader);
    controller.stop();
    controller.start();
    await settle();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    expect(controller.view()).toEqual({ kind: 'off' });
    expect(loader.listeners()).toBe(3);
  });

  it('lets work of an earlier start do nothing', async () => {
    const browser = fakeBrowser({ permission: 'granted', existingKey: KEY.bytes });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const look = browser.manager.getSubscription.bind(browser.manager);
    let first = true;
    browser.manager.getSubscription = async () => {
      if (first) {
        first = false;
        await held;
      }
      return look();
    };
    const loader = fakeLoader();
    const { controller } = startWith(loader, browser);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
    await settle();
    controller.stop();
    controller.start();
    const before = loader.sent.length;
    release();
    await settle();
    expect(loader.sent.slice(before).some((m) => m.message['t'] === 'pushSubscribe')).toBe(false);
  });

  it('does not let an earlier turn-on write into the new run', async () => {
    const loader = fakeLoader();
    const { controller } = startWith(loader);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();

    let release!: (sent: boolean) => void;
    let entered!: () => void;
    const sending = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const send = loader.api.sendInner;
    (loader.api as { sendInner: WingmanLoaderApi['sendInner'] }).sendInner = async (room, message) => {
      if (message['t'] === 'pushSubscribe') {
        entered();
        return sending;
      }
      return send(room, message);
    };
    const turning = controller.turnOn();
    await inFlight;
    controller.stop();
    controller.start();
    release(false);
    await turning;

    expect((controller as unknown as { _message?: string })._message).toBeUndefined();
  });

  it('gives a new run a queue that old, never-ending work cannot block', async () => {
    const loader = fakeLoader();
    const { controller } = startWith(loader);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    const send = loader.api.sendInner;
    let first = true;
    let subscriptions = 0;
    (loader.api as { sendInner: WingmanLoaderApi['sendInner'] }).sendInner = (room, message) => {
      if (message['t'] === 'pushSubscribe') {
        subscriptions += 1;
        if (first) {
          first = false;
          return new Promise<boolean>(() => undefined);
        }
      }
      return send(room, message);
    };
    void controller.turnOn();
    await settle();

    controller.stop();
    controller.start();
    await settle();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    const fresh = controller.turnOn();
    let finished = false;
    void fresh.then(() => {
      finished = true;
    });
    await settle();

    expect(finished).toBe(true);
    expect(subscriptions).toBe(2);
    await fresh;
  });

  it('stops listening when it is stopped', async () => {
    const loader = fakeLoader();
    const { controller } = startWith(loader);
    expect(loader.listeners()).toBe(3);
    controller.stop();
    expect(loader.listeners()).toBe(0);
  });
});

describe('PushController — after a tap, the user\'s word stands', () => {
  it.each([
    ['the question\'s answer first', ['pushQuery', 'pushUnsubscribe']],
    ['the turn-off\'s answer first', ['pushUnsubscribe', 'pushQuery']],
  ] as const)(
    'a question out beside a turn-off: each is matched by its number (%s)',
    async (_order, order) => {
      const browser = fakeBrowser({ permission: 'granted' });
      const loader = fakeLoader();
      const { controller } = startWith(loader, browser);
      loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
      await settle();
      await controller.turnOn();
      loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true }, 'pushSubscribe');
      await settle();

      // A reconnect: a question goes out and is not answered yet; then the
      // turn-off, whose answer is held too.
      loader.setConnection('reconnecting');
      loader.setConnection('online');
      await settle();
      loader.answerTurnOffWith(undefined);
      const turning = controller.turnOff();
      await settle();
      const sentOff = loader.sent.length;

      // The question's answer says what the computer held before; the
      // turn-off's says it holds nothing now.
      const answers: Record<string, Record<string, unknown>> = {
        pushQuery: { t: 'pushStatus', publicKey: KEY.text, subscribed: true },
        pushUnsubscribe: { t: 'pushStatus', publicKey: KEY.text, subscribed: false },
      };
      for (const kind of order) {
        loader.answer(answers[kind]!, kind);
        await settle();
      }
      await turning;
      await settle();

      // Off, and the browser has let go — the turn-off's own answer decided.
      expect(browser.current()).toBeNull();
      expect(loader.sent.slice(sentOff).some((m) => m.message['t'] === 'pushSubscribe')).toBe(false);
      expect(controller.view()).toEqual({ kind: 'off' });
    },
  );

  it("keeps the browser's copy when the turn-off is refused, whatever the question said", async () => {
    const browser = fakeBrowser({ permission: 'granted' });
    const loader = fakeLoader();
    const { controller } = startWith(loader, browser);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    await controller.turnOn();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true }, 'pushSubscribe');
    await settle();
    loader.setConnection('reconnecting');
    loader.setConnection('online');
    await settle();
    loader.answerTurnOffWith(undefined);
    const turning = controller.turnOff();
    await settle();

    // A stale "nothing held" to the question, then the turn-off refused.
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false }, 'pushQuery');
    await settle();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true, problem: 'refused' }, 'pushUnsubscribe');
    await turning;
    await settle();

    expect(browser.current()).not.toBeNull();
    expect(controller.view()).toMatchObject({ kind: 'on' });
  });

  it('a fresh start renews again', async () => {
    const browser = fakeBrowser({ permission: 'granted', existingKey: KEY.bytes });
    const loader = fakeLoader();
    const { controller } = startWith(loader, browser);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    await controller.turnOn();
    controller.stop();
    controller.start();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true });
    await settle();
    expect(loader.sent.at(-1)?.message['t']).toBe('pushSubscribe');
  });
});

describe('PushController — a reconnect with no window ready', () => {
  it('asks the window that becomes ready afterwards', async () => {
    const loader = fakeLoader();
    startWith(loader);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    loader.setRooms([]);
    loader.setConnection('reconnecting');
    loader.setConnection('online');
    await settle();
    const asked = loader.sent.filter((m) => m.message['t'] === 'pushQuery').length;

    loader.setRooms([{ room: 'r1', state: 'ready' }]);
    await settle();

    expect(loader.sent.filter((m) => m.message['t'] === 'pushQuery').length).toBe(asked + 1);
  });
});

describe('PushController — the computer\'s answer takes back a stale word', () => {
  it("clears 'not sent' once the computer answers", async () => {
    const loader = fakeLoader();
    const { controller } = startWith(loader);
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
    await settle();
    loader.failSends();
    await controller.turnOn();
    expect(controller.view()).toMatchObject({ message: /Not sent/ });

    // Tried again; the computer answers the subscribe.
    loader.passSends();
    await controller.turnOn();
    loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true }, 'pushSubscribe');
    await settle();
    expect(controller.view()).toEqual({ kind: 'on' });
  });
});

/** A loader before version 2: one computer, the page's own registration. */
const LOADER_1 = { apiVersion: 1 } as WingmanLoaderApi;

describe('browserPushPlatform', () => {
  it('detects service-worker push', () => {
    vi.stubGlobal('Notification', function () {});
    vi.stubGlobal('PushManager', function () {});
    vi.stubGlobal('navigator', { serviceWorker: {} });
    vi.stubGlobal('pushManager', undefined);
    expect(browserPushPlatform.support()).toBe('available');
  });

  it('detects declarative page push', () => {
    vi.stubGlobal('Notification', function () {});
    vi.stubGlobal('PushManager', undefined);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('pushManager', {});
    expect(browserPushPlatform.support()).toBe('available');
  });

  it('distinguishes an iPhone browser tab from other unsupported browsers', () => {
    vi.stubGlobal('Notification', undefined);
    vi.stubGlobal('PushManager', undefined);
    vi.stubGlobal('pushManager', undefined);
    vi.stubGlobal('navigator', { standalone: false });
    expect(browserPushPlatform.support()).toBe('needs-home-screen');
    vi.stubGlobal('navigator', { standalone: true });
    expect(browserPushPlatform.support()).toBe('unsupported');
  });

  it("returns the service worker's push manager", async () => {
    const manager = {};
    vi.stubGlobal('navigator', {
      serviceWorker: { ready: Promise.resolve({ pushManager: manager }) },
    });
    vi.stubGlobal('pushManager', undefined);
    await expect(browserPushPlatform.pushManager(LOADER_1)).resolves.toBe(manager);
  });

  it('falls back to declarative page push when the service worker fails', async () => {
    const manager = {};
    vi.stubGlobal('navigator', {
      serviceWorker: { ready: Promise.reject(new Error('no worker')) },
    });
    vi.stubGlobal('pushManager', manager);
    await expect(browserPushPlatform.pushManager(LOADER_1)).resolves.toBe(manager);
  });

  it('falls back to declarative page push when the service worker takes too long', async () => {
    vi.useFakeTimers();
    try {
      const manager = {};
      vi.stubGlobal('navigator', {
        serviceWorker: { ready: new Promise(() => undefined) },
      });
      vi.stubGlobal('pushManager', manager);
      const finding = browserPushPlatform.pushManager(LOADER_1);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(finding).resolves.toBe(manager);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("browserPushPlatform — a loader of version 2: this computer's own registration", () => {
  /** A service worker as the registration holds it, whose state the test moves on. */
  function fakeWorker(state = 'installing') {
    const listeners = new Set<() => void>();
    return {
      state,
      addEventListener: (_type: 'statechange', listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: 'statechange', listener: () => void) => listeners.delete(listener),
      listeners: () => listeners.size,
      moveTo(next: string, registration?: { active: unknown }) {
        this.state = next;
        // The registration's active worker is set as the worker starts activating.
        if (registration && (next === 'activating' || next === 'activated')) registration.active = this;
        for (const listener of [...listeners]) listener();
      },
    };
  }

  /** A registration as the browser makes it — the push manager is the test's. */
  function registration(over: Record<string, unknown> = {}) {
    const pushManager = { getSubscription: async () => null, subscribe: async () => ({}) };
    return { scope: 'https://relay.example.com/m/machine-1/', pushManager, active: null, installing: null, waiting: null, ...over };
  }

  /** A loader of version 2 that hands over this registration. */
  function loader2(ask: () => Promise<unknown>): WingmanLoaderApi {
    return { apiVersion: 2, pushRegistration: ask } as unknown as WingmanLoaderApi;
  }

  /** The page's own push managers — the ones loader 2's computers must not share. */
  function stubPagePush(): void {
    vi.stubGlobal('navigator', {
      serviceWorker: { ready: Promise.resolve({ pushManager: { page: 'worker' } }) },
    });
    vi.stubGlobal('pushManager', { page: 'declarative' });
  }

  it("uses the registration's push manager when its worker is running — not the page's", async () => {
    stubPagePush();
    const running = registration({ active: {} });
    await expect(browserPushPlatform.pushManager(loader2(async () => running))).resolves.toBe(
      running.pushManager,
    );
  });

  it('waits for a new worker to start before it is used', async () => {
    stubPagePush();
    const worker = fakeWorker('installing');
    const fresh = registration({ installing: worker });
    let found: unknown = 'not yet';
    void browserPushPlatform.pushManager(loader2(async () => fresh)).then((manager) => {
      found = manager;
    });
    await settle();
    expect(found).toBe('not yet');
    worker.moveTo('installed', fresh);
    await settle();
    expect(found).toBe('not yet');
    worker.moveTo('activating', fresh);
    await settle();
    expect(found).toBe(fresh.pushManager);
    expect(worker.listeners()).toBe(0);
  });

  it('waits for a worker that is waiting too', async () => {
    const worker = fakeWorker('installed');
    const waiting = registration({ waiting: worker });
    const finding = browserPushPlatform.pushManager(loader2(async () => waiting));
    worker.moveTo('activated', waiting);
    await expect(finding).resolves.toBe(waiting.pushManager);
  });

  it('gives up on a worker that failed', async () => {
    const worker = fakeWorker('installing');
    const failing = registration({ installing: worker });
    const finding = browserPushPlatform.pushManager(loader2(async () => failing));
    await settle();
    expect(worker.listeners()).toBe(1);
    worker.moveTo('redundant');
    await expect(finding).resolves.toBeUndefined();
    expect(worker.listeners()).toBe(0);
    // One that failed before it was handed over is not waited for.
    await expect(
      browserPushPlatform.pushManager(loader2(async () => registration({ installing: fakeWorker('redundant') }))),
    ).resolves.toBeUndefined();
  });

  it('gives up on a registration that has no worker at all', async () => {
    await expect(browserPushPlatform.pushManager(loader2(async () => registration()))).resolves.toBeUndefined();
  });

  it('takes a registration that does not say how its worker stands at its word', async () => {
    const bare: Partial<ReturnType<typeof registration>> = registration();
    delete bare.active;
    await expect(browserPushPlatform.pushManager(loader2(async () => bare))).resolves.toBe(bare.pushManager);
  });

  it("does not fall back to the page's push managers when the loader has no registration", async () => {
    stubPagePush();
    await expect(browserPushPlatform.pushManager(loader2(async () => undefined))).resolves.toBeUndefined();
    await expect(
      browserPushPlatform.pushManager(loader2(() => Promise.reject(new Error('not registered')))),
    ).resolves.toBeUndefined();
  });

  it('gives up when the registration or its worker takes too long', async () => {
    vi.useFakeTimers();
    try {
      const never = browserPushPlatform.pushManager(loader2(() => new Promise(() => undefined)));
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(never).resolves.toBeUndefined();

      const worker = fakeWorker('installing');
      const stuck = browserPushPlatform.pushManager(
        loader2(async () => registration({ installing: worker })),
      );
      await vi.advanceTimersByTimeAsync(9_999);
      expect(worker.listeners()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(stuck).resolves.toBeUndefined();
      expect(worker.listeners()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never uses the page's push managers for a loader of version 2, even one that offers no registration", async () => {
    stubPagePush();
    const bare = { apiVersion: 2 } as WingmanLoaderApi;
    await expect(browserPushPlatform.pushManager(bare)).resolves.toBeUndefined();
    const later = { apiVersion: 3 } as WingmanLoaderApi;
    await expect(browserPushPlatform.pushManager(later)).resolves.toBeUndefined();
  });
});

describe('PushController — the push manager', () => {
  it('is asked for with the loader that started the page', async () => {
    const asked: WingmanLoaderApi[] = [];
    const browser = fakeBrowser();
    const manager = browser.manager;
    const platform: PushPlatform = {
      ...browser.platform,
      pushManager: async (loader) => {
        asked.push(loader);
        return manager;
      },
    };
    const loader = fakeLoader();
    controller = new PushController(loader.api, platform);
    controller.start();
    await settle();
    expect(asked).toEqual([loader.api]);
  });
});

describe('PushController — a turn-off that timed out, and the answers that come after', () => {
  it('lets the question sent before the turn-off answer nothing asked after it', async () => {
    vi.useFakeTimers();
    try {
      const browser = fakeBrowser({ permission: 'granted' });
      const loader = fakeLoader();
      const { controller } = startWith(loader, browser);
      await vi.advanceTimersByTimeAsync(0);
      loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: false });
      await vi.advanceTimersByTimeAsync(0);
      await controller.turnOn();
      loader.answer({ t: 'pushStatus', publicKey: KEY.text, subscribed: true }, 'pushSubscribe');
      await vi.advanceTimersByTimeAsync(0);

      // A question goes out (a reconnect) and stays unanswered; the turn-off
      // goes too, and its answer does not come in time.
      loader.setConnection('reconnecting');
      loader.setConnection('online');
      await vi.advanceTimersByTimeAsync(0);
      const oldQuestion = loader.refOf('pushQuery')!;
      loader.answerTurnOffWith(undefined);
      const turning = controller.turnOff();
      await vi.advanceTimersByTimeAsync(PUSH_ANSWER_WAIT_MS + 1);
      await turning;
      const turnOff = loader.refOf('pushUnsubscribe')!;
      const followUp = loader.refOf('pushQuery')!;
      expect(followUp).toBeGreaterThan(turnOff);

      // The host answers in order: the old question (before the turn-off),
      // the turn-off, the follow-up question (after it).
      const deliver = (ref: number, subscribed: boolean): void =>
        loader.raw({ t: 'pushStatus', ref, publicKey: KEY.text, subscribed });
      deliver(oldQuestion, true);
      await vi.advanceTimersByTimeAsync(0);
      deliver(turnOff, false);
      await vi.advanceTimersByTimeAsync(0);
      deliver(followUp, false);
      await vi.advanceTimersByTimeAsync(0);

      expect(controller.view()).toMatchObject({ kind: 'off' });
      // And the question is over: nothing more is asked.
      const asked = loader.sent.filter((m) => m.message['t'] === 'pushQuery').length;
      await vi.advanceTimersByTimeAsync(PUSH_RETRY_CAP_MS * 2);
      expect(loader.sent.filter((m) => m.message['t'] === 'pushQuery').length).toBe(asked);
    } finally {
      vi.useRealTimers();
    }
  });
});
