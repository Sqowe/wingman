/**
 * Unit tests for the Remote Control settings.
 *
 * The normalisation is what stands between a hand-edited `settings.json` and
 * a state the code cannot reason about. Here: what the reader makes of the
 * settings. The rules for the relay's address — the refusals — are the Sqowe
 * remote kit's, and are tested with it (`relay-url` of
 * `@sqowe/remote-protocol/host`).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('vscode', async () => import('../__mocks__/vscode'));

import * as vscode from 'vscode';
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
