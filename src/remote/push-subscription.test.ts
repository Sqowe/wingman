/**
 * The push subscription a phone sends: what is accepted, and where the host
 * may send. The endpoint is an address the host will POST to, so anything
 * but a known push service, written canonically, is refused.
 */

import { describe, it, expect } from 'vitest';
import { createECDH, randomBytes } from 'node:crypto';
import {
  checkPushEndpoint,
  isPushServiceHost,
  parsePushSubscription,
  pushEndpointHost,
  PUSH_MAX_ENDPOINT_CHARS,
} from './push-subscription';

function browserKeys(): { p256dh: string; auth: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
}

const FCM = 'https://fcm.googleapis.com/fcm/send/abc:APA91bH-def_ghi';

describe('checkPushEndpoint', () => {
  it('accepts the known push services', () => {
    for (const endpoint of [
      FCM,
      'https://web.push.apple.com/QGuQyavXutnMH8',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABk',
      'https://wns2-par02p.notify.windows.com/w/?token=BQYAAAB',
    ]) {
      expect(checkPushEndpoint(endpoint), endpoint).toBeUndefined();
    }
  });

  it('refuses any other host — a phone must not steer the host anywhere', () => {
    expect(checkPushEndpoint('https://example.com/push')).toMatch(/not a known push service/);
    expect(checkPushEndpoint('https://fcm.googleapis.com.evil.com/x')).toMatch(/not a known/);
    expect(checkPushEndpoint('https://evilpush.apple.com/x')).toMatch(/not a known/);
    expect(checkPushEndpoint('https://push.apple.com/x')).toMatch(/not a known/);
    expect(checkPushEndpoint('https://127.0.0.1/x')).toMatch(/not a known/);
  });

  it('refuses plain http, a port, and credentials', () => {
    expect(checkPushEndpoint('http://fcm.googleapis.com/fcm/send/x')).toMatch(/not https/);
    expect(checkPushEndpoint('https://fcm.googleapis.com:8443/fcm/send/x')).toMatch(/port/);
    expect(checkPushEndpoint('https://user:pw@fcm.googleapis.com/fcm/send/x')).toMatch(
      /credentials/,
    );
  });

  it('refuses an address the two URL parsers could read differently', () => {
    // WHATWG reads the host as evil.com; written back, it is not the same text.
    expect(checkPushEndpoint('https://evil.com\\@fcm.googleapis.com/x')).toBeDefined();
    expect(checkPushEndpoint('https://FCM.googleapis.com/fcm/send/x')).toMatch(/canonically/);
    expect(checkPushEndpoint('https://fcm.googleapis.com@evil.com/x')).toBeDefined();
  });

  it('refuses what is not an address, and one that is too long', () => {
    expect(checkPushEndpoint(undefined)).toBe('no endpoint');
    expect(checkPushEndpoint(42)).toBe('no endpoint');
    expect(checkPushEndpoint('not a url')).toMatch(/not a URL/);
    expect(checkPushEndpoint(`${FCM}${'a'.repeat(PUSH_MAX_ENDPOINT_CHARS)}`)).toMatch(/too long/);
  });
});

describe('isPushServiceHost', () => {
  it('takes exact hosts and suffixes with a label before them', () => {
    expect(isPushServiceHost('fcm.googleapis.com')).toBe(true);
    expect(isPushServiceHost('web.push.apple.com')).toBe(true);
    expect(isPushServiceHost('.push.apple.com')).toBe(false);
    expect(isPushServiceHost('googleapis.com')).toBe(false);
  });
});

describe('parsePushSubscription', () => {
  it('reads what a browser gives — and builds a fresh object', () => {
    const keys = browserKeys();
    const parsed = parsePushSubscription({
      endpoint: FCM,
      expirationTime: null,
      keys,
      extra: 'dropped',
    });
    expect(parsed).toEqual({ ok: true, subscription: { endpoint: FCM, keys } });
  });

  it('keeps an expiration time that is a time', () => {
    const parsed = parsePushSubscription({ endpoint: FCM, expirationTime: 1_800_000_000_000, keys: browserKeys() });
    expect(parsed.ok && parsed.subscription.expirationTime).toBe(1_800_000_000_000);
    expect(
      parsePushSubscription({ endpoint: FCM, expirationTime: 'soon', keys: browserKeys() }).ok,
    ).toBe(false);
  });

  it('accepts padded keys and keeps them unpadded', () => {
    const keys = browserKeys();
    const parsed = parsePushSubscription({
      endpoint: FCM,
      keys: { p256dh: `${keys.p256dh}=`, auth: `${keys.auth}==` },
    });
    expect(parsed.ok && parsed.subscription.keys).toEqual(keys);
  });

  it('refuses keys of the wrong size or shape', () => {
    const keys = browserKeys();
    const bad = [
      { p256dh: keys.p256dh.slice(0, 40), auth: keys.auth },
      { p256dh: keys.p256dh, auth: randomBytes(8).toString('base64url') },
      // A compressed point is not what a browser gives.
      { p256dh: Buffer.concat([Buffer.from([0x02]), randomBytes(64)]).toString('base64url'), auth: keys.auth },
      { p256dh: 'not base64!', auth: keys.auth },
      { p256dh: keys.p256dh },
    ];
    for (const k of bad) {
      expect(parsePushSubscription({ endpoint: FCM, keys: k }).ok).toBe(false);
    }
    expect(parsePushSubscription({ endpoint: FCM }).ok).toBe(false);
  });

  it('refuses a subscription to an endpoint the host does not send to', () => {
    const parsed = parsePushSubscription({ endpoint: 'https://example.com/x', keys: browserKeys() });
    expect(parsed).toEqual({ ok: false, reason: 'the endpoint is not a known push service' });
  });

  it('refuses what is not a subscription', () => {
    expect(parsePushSubscription(null).ok).toBe(false);
    expect(parsePushSubscription([]).ok).toBe(false);
    expect(parsePushSubscription('x').ok).toBe(false);
  });
});

describe('pushEndpointHost', () => {
  it('names the push service only — the endpoint is a capability', () => {
    expect(pushEndpointHost(FCM)).toBe('fcm.googleapis.com');
    expect(pushEndpointHost('nonsense')).toBe('an unknown push service');
  });
});
