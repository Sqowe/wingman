/**
 * The phone's link to the relay — the addresses and the wait.
 */

import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  deviceChannelUrl,
  pairChannelUrl,
  phoneBackoffMs,
  relayWebSocketBase,
} from './remote-phone-link';
import { importDeviceKey, type RemoteCrypto } from './remote-crypto';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;

describe("the phone's link to the relay", () => {
  it('connects back to the server that served the page, and nowhere else', () => {
    expect(relayWebSocketBase('https://relay.example.com')).toBe('wss://relay.example.com');
    expect(relayWebSocketBase('https://relay.example.com:8443/pair')).toBe(
      'wss://relay.example.com:8443',
    );
    expect(relayWebSocketBase('http://localhost:8787')).toBe('ws://localhost:8787');
    expect(relayWebSocketBase('file:///index.html')).toBeNull();
    expect(relayWebSocketBase('blob:https://relay.example.com/1')).toBeNull();
    expect(relayWebSocketBase('not a url')).toBeNull();
  });

  it('builds the endpoints the relay routes by', () => {
    expect(pairChannelUrl('wss://r', 'm 1', 'p/1')).toBe(
      'wss://r/ws/v1/pair?machine=m%201&pair=p%2F1',
    );
    expect(deviceChannelUrl('wss://r', 'm', 'd&x')).toBe(
      'wss://r/ws/v1/device?machine=m&device=d%26x',
    );
  });

  it('waits longer after every attempt, up to the cap', () => {
    const exact = (): number => 0;
    expect(phoneBackoffMs(0, 1000, 30_000, exact)).toBe(1000);
    expect(phoneBackoffMs(1, 1000, 30_000, exact)).toBe(2000);
    expect(phoneBackoffMs(4, 1000, 30_000, exact)).toBe(16_000);
    expect(phoneBackoffMs(5, 1000, 30_000, exact)).toBe(30_000);
    expect(phoneBackoffMs(500, 1000, 30_000, exact)).toBe(30_000);
    // Up to a quarter is taken off at random.
    expect(phoneBackoffMs(0, 1000, 30_000, () => 1)).toBe(750);
  });

  it('keeps the device key where the page cannot read it back', async () => {
    const key = await importDeviceKey(crypto, new Uint8Array(32).fill(1));

    expect(key.extractable).toBe(false);
    expect(key.usages).toEqual(['deriveBits']);
    await expect(importDeviceKey(crypto, new Uint8Array(16))).rejects.toThrow();
  });
});
