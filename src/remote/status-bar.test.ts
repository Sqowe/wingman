/**
 * Tests for the Remote Control status-bar item's context key.
 *
 * The commands' `enablement` clauses read the key, so what matters is that it
 * holds the state the item shows, from the very first moment, and that it is
 * published once per change rather than once per update.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';

vi.mock('vscode', async () => import('../__mocks__/vscode'));

import * as vscode from 'vscode';
import { RemoteStatusBar } from './status-bar';
import { REMOTE_STATE_CONTEXT_KEY } from './remote-session';

afterEach(() => {
  vi.restoreAllMocks();
});

/** The values published to the state key, in order. */
function publishedStates(spy: { mock: { calls: unknown[][] } }): unknown[] {
  return spy.mock.calls
    .filter((call) => call[0] === 'setContext' && call[1] === REMOTE_STATE_CONTEXT_KEY)
    .map((call) => call[2]);
}

describe('RemoteStatusBar — the state context key', () => {
  it('publishes "off" when it is created', () => {
    const exec = vi.spyOn(vscode.commands, 'executeCommand');
    const bar = new RemoteStatusBar();
    expect(publishedStates(exec)).toEqual(['off']);
    bar.dispose();
  });

  it('publishes every state the item shows, once per change', () => {
    const exec = vi.spyOn(vscode.commands, 'executeCommand');
    const bar = new RemoteStatusBar();
    bar.update('connecting');
    bar.update('online');
    // A phone connects and leaves: the item changes, the state does not.
    bar.update('online', undefined, 1);
    bar.update('online', undefined, 0);
    bar.update('error', 'the relay refused the token');
    bar.update('off');
    bar.update('off');
    expect(publishedStates(exec)).toEqual(['off', 'connecting', 'online', 'error', 'off']);
    bar.dispose();
  });
});
