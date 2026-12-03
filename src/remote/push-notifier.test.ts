/**
 * The window's push notifications: how push stands for a phone, its
 * subscription and unsubscription, and the notices — sent only when the
 * policy says so, to every phone that subscribed, one after another, with a
 * gone subscription deleted by the endpoint that was sent to.
 */

import { describe, it, expect, vi } from 'vitest';
import { createECDH, randomBytes } from 'node:crypto';
import { PushNotifier, type PushNotifierOptions } from './push-notifier';
import { PushStore, pushSubscriptionSecretKey } from './push-store';
import { PushSender, type PushSendFunction } from './push-sender';
import { deviceSecretKey, type DeviceSecrets } from './device-store';

function makeSecrets(): DeviceSecrets & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    get: async (key) => values.get(key),
    store: async (key, value) => {
      values.set(key, value);
    },
    delete: async (key) => {
      values.delete(key);
    },
  };
}

function subscription(endpoint = 'https://fcm.googleapis.com/fcm/send/abc'): Record<string, unknown> {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  };
}

const NOW = 1_800_000_000_000;

function setup(over: Partial<PushNotifierOptions> = {}, send?: PushSendFunction) {
  const secrets = makeSecrets();
  secrets.values.set(deviceSecretKey('phone-1'), 'k');
  secrets.values.set(deviceSecretKey('phone-2'), 'k');
  const store = new PushStore(secrets);
  const sent: Array<{ endpoint: string; payload: string; options: Record<string, unknown> }> = [];
  const sender = new PushSender({
    send:
      send ??
      (async (sub, payload, options) => {
        sent.push({ endpoint: sub.endpoint, payload, options: options as Record<string, unknown> });
        return { statusCode: 201 };
      }),
  });
  const state = { focused: false, visible: false, finish: true };
  const notifier = new PushNotifier({
    store,
    sender,
    room: 'room-1',
    roomName: () => 'project',
    relayBase: 'https://relay.example.com',
    deviceIds: () => ['phone-1', 'phone-2'],
    windowFocused: () => state.focused,
    phoneVisible: () => state.visible,
    notifyOnFinish: () => state.finish,
    now: () => NOW,
    ...over,
  });
  return { secrets, store, notifier, sent, state };
}

describe('PushNotifier — the phone asks', () => {
  it('gives the key to subscribe with — made when there is none', async () => {
    const { notifier, store } = setup();
    const status = await notifier.status('phone-1');
    expect(status).toEqual({
      t: 'pushStatus',
      publicKey: (await store.vapidKeys()).publicKey,
      subscribed: false,
    });
  });

  it('keeps a subscription and says so', async () => {
    const { notifier, store } = setup();
    const { publicKey } = await store.vapidKeys();
    const status = await notifier.subscribe('phone-1', subscription(), publicKey);
    expect(status).toMatchObject({ subscribed: true, publicKey });
    expect(status.problem).toBeUndefined();
  });

  it('says so when the browser uses a push service the host does not send to', async () => {
    const { notifier, store, secrets } = setup();
    const { publicKey } = await store.vapidKeys();
    const status = await notifier.subscribe('phone-1', subscription('https://push.example.com/x'), publicKey);
    expect(status).toMatchObject({ subscribed: false, problem: 'unsupported-service' });
    expect(secrets.values.has(pushSubscriptionSecretKey('phone-1'))).toBe(false);
  });

  it('refuses a subscription for another key pair — and gives the right key', async () => {
    const { notifier, store } = setup();
    const { publicKey } = await store.vapidKeys();
    const status = await notifier.subscribe('phone-1', subscription(), 'B'.repeat(87));
    expect(status).toEqual({ t: 'pushStatus', publicKey, subscribed: false, problem: 'refused' });
  });

  it('says push is unavailable when the key pair cannot be kept', async () => {
    const { notifier, secrets } = setup();
    secrets.store = async () => {
      throw new Error('keychain locked');
    };
    expect(await notifier.status('phone-1')).toEqual({
      t: 'pushStatus',
      subscribed: false,
      problem: 'unavailable',
    });
  });

  it("unsubscribes the phone's subscription, whichever it is, when no endpoint is named", async () => {
    const { notifier, store } = setup();
    const { publicKey } = await store.vapidKeys();
    await notifier.subscribe('phone-1', subscription('https://fcm.googleapis.com/fcm/send/a'), publicKey);
    expect((await notifier.unsubscribe('phone-1')).subscribed).toBe(false);
    expect(await store.hasSubscription('phone-1')).toBe(false);
  });

  it('unsubscribes the endpoint it is told', async () => {
    const { notifier, store } = setup();
    const { publicKey } = await store.vapidKeys();
    await notifier.subscribe('phone-1', subscription('https://fcm.googleapis.com/fcm/send/a'), publicKey);
    expect(
      (await notifier.unsubscribe('phone-1', 'https://fcm.googleapis.com/fcm/send/other')).subscribed,
    ).toBe(true);
    expect((await notifier.unsubscribe('phone-1', 'https://fcm.googleapis.com/fcm/send/a')).subscribed).toBe(
      false,
    );
  });
});

describe('PushNotifier — the notices', () => {
  it('sends a question to every phone that subscribed, with the policy\'s headers', async () => {
    const { notifier, store, sent } = setup();
    const { publicKey } = await store.vapidKeys();
    await notifier.subscribe('phone-1', subscription('https://fcm.googleapis.com/fcm/send/1'), publicKey);

    await notifier.notify('question', NOW + 60_000);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.endpoint).toBe('https://fcm.googleapis.com/fcm/send/1');
    expect(JSON.parse(sent[0]?.payload ?? '')).toMatchObject({
      web_push: 8030,
      notification: { title: 'Wingman · project', body: 'Needs an answer' },
    });
    expect(sent[0]?.options).toMatchObject({ TTL: 60, urgency: 'high' });
    expect((sent[0]?.options['vapidDetails'] as { subject: string }).subject).toBe(
      'https://relay.example.com',
    );
  });

  it('sends nothing while the window has the focus, or a phone is looking', async () => {
    const { notifier, store, sent, state } = setup();
    await notifier.subscribe('phone-1', subscription(), (await store.vapidKeys()).publicKey);
    state.focused = true;
    await notifier.notify('question');
    state.focused = false;
    state.visible = true;
    await notifier.notify('question');
    expect(sent).toEqual([]);
  });

  it('sends a finished run only while notifyOnFinish is on', async () => {
    const { notifier, store, sent, state } = setup();
    await notifier.subscribe('phone-1', subscription(), (await store.vapidKeys()).publicKey);
    state.finish = false;
    await notifier.notify('finished');
    expect(sent).toEqual([]);
    state.finish = true;
    await notifier.notify('finished');
    expect(JSON.parse(sent[0]?.payload ?? '').notification.body).toBe('Finished');
  });

  it('makes no key pair for a notice — no phone has subscribed', async () => {
    const { notifier, secrets, sent } = setup();
    await notifier.notify('question');
    expect(sent).toEqual([]);
    expect([...secrets.values.keys()].some((k) => k.includes('push'))).toBe(false);
  });

  it('does not send to a phone that is not in the list any more', async () => {
    const { notifier, store, sent } = setup({ deviceIds: () => ['phone-2'] });
    await notifier.subscribe('phone-1', subscription(), (await store.vapidKeys()).publicKey);
    await notifier.notify('question');
    expect(sent).toEqual([]);
  });

  it('deletes a subscription the push service says is gone', async () => {
    const send = vi.fn<PushSendFunction>(async () => {
      throw Object.assign(new Error('gone'), { statusCode: 410 });
    });
    const { notifier, store } = setup({}, send);
    await notifier.subscribe('phone-1', subscription(), (await store.vapidKeys()).publicKey);
    await notifier.notify('question');
    expect(await store.hasSubscription('phone-1')).toBe(false);
  });

  it('keeps a subscription made while the gone one was being sent to', async () => {
    let resubscribe: (() => Promise<unknown>) | undefined;
    const send: PushSendFunction = async () => {
      await resubscribe?.();
      throw Object.assign(new Error('gone'), { statusCode: 404 });
    };
    const { notifier, store } = setup({}, send);
    const { publicKey } = await store.vapidKeys();
    await notifier.subscribe('phone-1', subscription('https://fcm.googleapis.com/fcm/send/old'), publicKey);
    resubscribe = () =>
      store.setSubscription('phone-1', subscription('https://fcm.googleapis.com/fcm/send/new'), publicKey);

    await notifier.notify('question');

    expect((await store.subscription('phone-1'))?.subscription.endpoint).toBe(
      'https://fcm.googleapis.com/fcm/send/new',
    );
  });

  it('keeps a subscription made again at the same endpoint while the gone one was sent to', async () => {
    let resubscribe: (() => Promise<unknown>) | undefined;
    const send: PushSendFunction = async () => {
      await resubscribe?.();
      throw Object.assign(new Error('gone'), { statusCode: 410 });
    };
    const { notifier, store } = setup({}, send);
    const { publicKey } = await store.vapidKeys();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/same';
    await notifier.subscribe('phone-1', subscription(endpoint), publicKey);
    const fresh = subscription(endpoint);
    // Same endpoint, new keys — the record differs, though its time may not.
    resubscribe = async () => {
      await store.setSubscription('phone-1', fresh, publicKey);
    };

    await notifier.notify('question');

    const kept = await store.subscription('phone-1');
    expect(kept?.subscription.endpoint).toBe(endpoint);
    expect(kept?.subscription.keys).toEqual(fresh['keys']);
  });

  it('sends the notices one after another', async () => {
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const send: PushSendFunction = async (_sub, payload) => {
      const body = (JSON.parse(payload) as { notification: { body: string } }).notification.body;
      order.push(`start ${body}`);
      if (first) {
        first = false;
        await held;
      }
      order.push(`end ${body}`);
      return { statusCode: 201 };
    };
    const { notifier, store } = setup({}, send);
    await notifier.subscribe('phone-1', subscription(), (await store.vapidKeys()).publicKey);

    const one = notifier.notify('question');
    const two = notifier.notify('finished');
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await Promise.all([one, two]);

    expect(order).toEqual([
      'start Needs an answer',
      'end Needs an answer',
      'start Finished',
      'end Finished',
    ]);
  });

  it('sends nothing when it is disposed while a subscription is being read', async () => {
    const { notifier, store, sent } = setup();
    await notifier.subscribe('phone-1', subscription(), (await store.vapidKeys()).publicKey);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const reading = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const read = store.subscription.bind(store);
    store.subscription = async (deviceId: string) => {
      reached();
      await held;
      return read(deviceId);
    };

    const notifying = notifier.notify('question');
    await reading;
    notifier.dispose();
    release();
    await notifying;

    expect(sent).toEqual([]);
  });

  it("does not let one phone's failure keep the notice from the others", async () => {
    const { notifier, store, sent } = setup();
    const { publicKey } = await store.vapidKeys();
    await notifier.subscribe('phone-1', subscription('https://fcm.googleapis.com/fcm/send/1'), publicKey);
    await notifier.subscribe('phone-2', subscription('https://fcm.googleapis.com/fcm/send/2'), publicKey);
    const read = store.subscription.bind(store);
    store.subscription = async (deviceId: string) => {
      if (deviceId === 'phone-1') throw new Error('keychain locked');
      return read(deviceId);
    };

    await notifier.notify('question');

    expect(sent.map((s) => s.endpoint)).toEqual(['https://fcm.googleapis.com/fcm/send/2']);
  });

  it('goes on to the next phone when a gone subscription cannot be deleted', async () => {
    let calls = 0;
    const send: PushSendFunction = async (sub) => {
      calls += 1;
      if (sub.endpoint.endsWith('/1')) throw Object.assign(new Error('gone'), { statusCode: 410 });
      return { statusCode: 201 };
    };
    const { notifier, store } = setup({}, send);
    const { publicKey } = await store.vapidKeys();
    await notifier.subscribe('phone-1', subscription('https://fcm.googleapis.com/fcm/send/1'), publicKey);
    await notifier.subscribe('phone-2', subscription('https://fcm.googleapis.com/fcm/send/2'), publicKey);
    store.deleteIfUnchanged = async () => {
      throw new Error('keychain locked');
    };

    await notifier.notify('question');

    expect(calls).toBe(2);
  });

  it('takes the time a question has left at the send — not when the notice began', async () => {
    let now = NOW;
    const sentTtl: number[] = [];
    const send: PushSendFunction = async (sub, _payload, options) => {
      sentTtl.push(options.TTL ?? -1);
      // The first phone's push service is slow.
      if (sub.endpoint.endsWith('/1')) now += 50_000;
      return { statusCode: 201 };
    };
    const { notifier, store } = setup({ now: () => now }, send);
    const { publicKey } = await store.vapidKeys();
    await notifier.subscribe('phone-1', subscription('https://fcm.googleapis.com/fcm/send/1'), publicKey);
    await notifier.subscribe('phone-2', subscription('https://fcm.googleapis.com/fcm/send/2'), publicKey);

    await notifier.notify('question', NOW + 60_000);

    expect(sentTtl).toEqual([60, 10]);
  });

  it('does not send a question that ran out while the notice went to the phones before', async () => {
    let now = NOW;
    const sent: string[] = [];
    const send: PushSendFunction = async (sub) => {
      sent.push(sub.endpoint);
      now += 120_000;
      return { statusCode: 201 };
    };
    const { notifier, store } = setup({ now: () => now }, send);
    const { publicKey } = await store.vapidKeys();
    await notifier.subscribe('phone-1', subscription('https://fcm.googleapis.com/fcm/send/1'), publicKey);
    await notifier.subscribe('phone-2', subscription('https://fcm.googleapis.com/fcm/send/2'), publicKey);

    await notifier.notify('question', NOW + 60_000);

    expect(sent).toEqual(['https://fcm.googleapis.com/fcm/send/1']);
  });

  it('sends nothing more once it is disposed', async () => {
    const { notifier, store, sent } = setup();
    await notifier.subscribe('phone-1', subscription(), (await store.vapidKeys()).publicKey);
    notifier.dispose();
    await notifier.notify('question');
    expect(sent).toEqual([]);
  });

  it('never rejects — a storage failure is logged', async () => {
    const log = vi.fn();
    const { notifier, store, secrets } = setup({ log });
    await notifier.subscribe('phone-1', subscription(), (await store.vapidKeys()).publicKey);
    secrets.get = async () => {
      throw new Error('keychain locked');
    };
    store.invalidate();
    await expect(notifier.notify('question')).resolves.toBeUndefined();
    expect(log.mock.calls.flat().join('\n')).toMatch(/could not be sent/);
  });
});
