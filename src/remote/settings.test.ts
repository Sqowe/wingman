/**
 * Unit tests for the Remote Control settings.
 *
 * The normalisation is what stands between a hand-edited `settings.json` and
 * a state the code cannot reason about, so every branch is asserted here:
 * the defaults, the clamps, and the refusals.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('vscode', async () => import('../__mocks__/vscode'));

import * as vscode from 'vscode';
import {
  isLoopbackHost,
  normalizeRelayUrl,
  relayWebSocketUrl,
} from './settings';
import { readRemoteSettings } from './settings-host';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readRemoteSettings', () => {
  it('reads the master switch as off when nothing is configured', () => {
    const settings = readRemoteSettings();
    expect(settings.enabled).toBe(false);
    expect(settings.autoStart).toBe(false);
    expect(settings.relayUrl).toBe('');
  });

  it('refuses a relay address that would carry the token in the clear', () => {
    vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({
      get: (key: string, defaultValue?: unknown) =>
        key === 'relayUrl' ? 'http://relay.example.com' : defaultValue,
    } as never);
    expect(readRemoteSettings().relayUrl).toBe('');
  });

  it('reads an https relay address', () => {
    vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({
      get: (key: string, defaultValue?: unknown) =>
        key === 'relayUrl' ? 'https://relay.example.com/' : defaultValue,
    } as never);
    expect(readRemoteSettings().relayUrl).toBe('https://relay.example.com');
  });
});

describe('isLoopbackHost', () => {
  it('knows the loopback addresses', () => {
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('LOCALHOST')).toBe(true);
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('127.1.2.3')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
  });

  it('does not mistake another host for the loopback', () => {
    expect(isLoopbackHost('relay.example.com')).toBe(false);
    expect(isLoopbackHost('127.0.0.1.example.com')).toBe(false);
    expect(isLoopbackHost('192.168.1.10')).toBe(false);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
  });
});

describe('normalizeRelayUrl', () => {
  it('accepts an https address and drops a trailing slash', () => {
    expect(normalizeRelayUrl('https://relay.example.com/')).toBe('https://relay.example.com');
  });

  it('keeps a path prefix', () => {
    expect(normalizeRelayUrl('https://example.com/relay/')).toBe('https://example.com/relay');
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeRelayUrl('  https://relay.example.com  ')).toBe('https://relay.example.com');
  });

  it('refuses an empty value', () => {
    expect(normalizeRelayUrl('')).toBe('');
    expect(normalizeRelayUrl('   ')).toBe('');
    expect(normalizeRelayUrl(undefined)).toBe('');
  });

  it('refuses something that is not a URL', () => {
    expect(normalizeRelayUrl('relay.example.com')).toBe('');
    expect(normalizeRelayUrl('not a url at all')).toBe('');
  });

  it('refuses a scheme that is not http or https', () => {
    expect(normalizeRelayUrl('ws://relay.example.com')).toBe('');
    expect(normalizeRelayUrl('ftp://relay.example.com')).toBe('');
    expect(normalizeRelayUrl('file:///etc/passwd')).toBe('');
  });

  it('refuses credentials in the URL — they would end up in the log', () => {
    expect(normalizeRelayUrl('https://user:secret@relay.example.com')).toBe('');
  });

  it('refuses a plain http address that is not on this computer', () => {
    // The relay's token travels in an Authorization header. In the clear it
    // can be read by anybody on the path — and then used to open rooms on
    // the user's relay.
    expect(normalizeRelayUrl('http://relay.example.com')).toBe('');
    expect(normalizeRelayUrl('http://192.168.1.10:8080')).toBe('');
    expect(normalizeRelayUrl('http://relay.local')).toBe('');
  });

  it('accepts a plain http address for a relay on this computer', () => {
    expect(normalizeRelayUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(normalizeRelayUrl('http://localhost:8080')).toBe('http://localhost:8080');
    expect(normalizeRelayUrl('http://[::1]:8080')).toBe('http://[::1]:8080');
  });
});

describe('relayWebSocketUrl', () => {
  it('turns an https address into a wss address', () => {
    expect(relayWebSocketUrl('https://relay.example.com', 'machine-1')).toBe(
      'wss://relay.example.com/ws/v1/host?machine=machine-1',
    );
  });

  it('turns an http address into a ws address', () => {
    expect(relayWebSocketUrl('http://127.0.0.1:8080', 'machine-1')).toBe(
      'ws://127.0.0.1:8080/ws/v1/host?machine=machine-1',
    );
  });

  it('refuses a plain http address that is not on this computer', () => {
    expect(relayWebSocketUrl('http://relay.example.com', 'machine-1')).toBeNull();
  });

  it('keeps a path prefix in front of the host path', () => {
    expect(relayWebSocketUrl('https://example.com/relay', 'm1')).toBe(
      'wss://example.com/relay/ws/v1/host?machine=m1',
    );
  });

  it('escapes the machine id', () => {
    expect(relayWebSocketUrl('https://example.com', 'a b&c')).toBe(
      'wss://example.com/ws/v1/host?machine=a%20b%26c',
    );
  });

  it('refuses an unusable base URL', () => {
    expect(relayWebSocketUrl('', 'machine-1')).toBeNull();
    expect(relayWebSocketUrl('not a url', 'machine-1')).toBeNull();
  });

  it('refuses an empty machine id', () => {
    expect(relayWebSocketUrl('https://example.com', '')).toBeNull();
  });

  it('refuses a machine id beyond the relay’s id limit', () => {
    expect(relayWebSocketUrl('https://example.com', 'x'.repeat(129))).toBeNull();
  });
});
