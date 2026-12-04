/**
 * Sending one push: the endpoint is checked again, a gone subscription is
 * said, a failure is a result rather than an exception, and the request
 * `web-push` builds carries what the design asks for — and a payload only
 * the browser can read.
 */

import { describe, it, expect, vi } from 'vitest';
import { createECDH, randomBytes } from 'node:crypto';
import * as webPush from 'web-push';
// http_ece is web-push's own dependency; the test decrypts with it the way
// a browser would.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ece = require('http_ece') as {
  decrypt(buffer: Buffer, params: Record<string, unknown>): Buffer;
};
import { PushSender, type PushSendFunction } from './push-sender';
import { buildPushNotice, vapidSubject } from './push-policy';
import type { PushSubscriptionRecord } from './push-subscription';

const FCM = 'https://fcm.googleapis.com/fcm/send/abc';

function browser(): { ecdh: ReturnType<typeof createECDH>; auth: Buffer; subscription: PushSubscriptionRecord } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    ecdh,
    auth,
    subscription: {
      endpoint: FCM,
      keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
    },
  };
}

const vapid = webPush.generateVAPIDKeys();
const notice = buildPushNotice({
  kind: 'question',
  room: 'room-1',
  roomName: 'project',
  relayBase: 'https://relay.example.com',
});

function request(subscription: PushSubscriptionRecord) {
  return {
    subscription,
    notice,
    vapid,
    subject: vapidSubject('https://relay.example.com'),
    ttlSeconds: 120,
    urgency: 'high' as const,
  };
}

describe('PushSender', () => {
  it('hands web-push the VAPID key, the TTL, the urgency, the topic and a deadline', async () => {
    const send = vi.fn<PushSendFunction>(async () => ({ statusCode: 201 }));
    const sender = new PushSender({ send, timeoutMs: 5_000 });
    const { subscription } = browser();

    expect(await sender.send(request(subscription))).toEqual({ kind: 'sent', statusCode: 201 });
    expect(send).toHaveBeenCalledWith(subscription, notice.payload, {
      vapidDetails: {
        subject: 'https://relay.example.com',
        publicKey: vapid.publicKey,
        privateKey: vapid.privateKey,
      },
      TTL: 120,
      urgency: 'high',
      topic: notice.topic,
      contentEncoding: 'aes128gcm',
      timeout: 5_000,
    });
  });

  it('checks the endpoint again before it sends — whatever was stored', async () => {
    const send = vi.fn<PushSendFunction>(async () => ({ statusCode: 201 }));
    const sender = new PushSender({ send });
    const { subscription } = browser();

    const result = await sender.send(request({ ...subscription, endpoint: 'https://example.com/x' }));

    expect(result).toEqual({ kind: 'refused', reason: 'the endpoint is not a known push service' });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([404, 410])('says a subscription is gone when the push service answers %i', async (status) => {
    const send: PushSendFunction = async () => {
      throw new webPush.WebPushError('Received unexpected response code', status, {}, '', FCM);
    };
    const log = vi.fn();
    const result = await new PushSender({ send, log }).send(request(browser().subscription));

    expect(result).toEqual({ kind: 'gone', statusCode: status });
    // The log names the push service, never the endpoint.
    expect(log.mock.calls.flat().join('\n')).not.toContain('/fcm/send/abc');
  });

  it('reports another answer, or no answer, as a failure — and never throws', async () => {
    const answered: PushSendFunction = async () => {
      throw new webPush.WebPushError('Received unexpected response code', 429, {}, '', FCM);
    };
    expect(await new PushSender({ send: answered }).send(request(browser().subscription))).toEqual({
      kind: 'failed',
      reason: 'fcm.googleapis.com answered 429',
    });

    const broken: PushSendFunction = async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    };
    expect(await new PushSender({ send: broken }).send(request(browser().subscription))).toEqual({
      kind: 'failed',
      reason: 'fcm.googleapis.com: getaddrinfo ENOTFOUND',
    });
  });

  it('gives up on a request that hangs', async () => {
    vi.useFakeTimers();
    try {
      const send: PushSendFunction = () => new Promise(() => undefined);
      const sending = new PushSender({ send, timeoutMs: 100 }).send(request(browser().subscription));
      await vi.advanceTimersByTimeAsync(1_200);
      expect(await sending).toEqual({ kind: 'failed', reason: 'fcm.googleapis.com: no answer in time' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("web-push's request, as the sender configures it", () => {
  it('carries the headers of §9, and a payload only the browser can read', () => {
    const phone = browser();
    const details = webPush.generateRequestDetails(phone.subscription, notice.payload, {
      vapidDetails: { subject: 'https://relay.example.com', ...vapid },
      TTL: 120,
      urgency: 'high',
      topic: notice.topic,
      contentEncoding: 'aes128gcm',
    });

    expect(details.endpoint).toBe(FCM);
    expect(details.headers['TTL']).toBe(120);
    expect(details.headers['Urgency']).toBe('high');
    expect(details.headers['Topic']).toBe(notice.topic);
    expect(details.headers['Content-Encoding']).toBe('aes128gcm');
    expect(details.headers['Authorization']).toMatch(/^vapid t=[^,]+, k=/);
    // The payload is not in the clear.
    expect(details.body.toString('latin1')).not.toContain('Needs an answer');

    // The browser — and only the browser — decrypts it (RFC 8291).
    const plain = ece.decrypt(details.body, {
      version: 'aes128gcm',
      privateKey: phone.ecdh,
      authSecret: phone.auth,
    });
    expect(JSON.parse(plain.toString('utf8'))).toEqual(JSON.parse(notice.payload));
  });
});
