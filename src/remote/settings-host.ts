/**
 * Reading the Remote Control settings from VS Code.
 *
 * The normalisation lives in `settings.ts`, which is pure — no
 * extension-host import — so that the policy can be tested without the VS
 * Code runtime, and so that the modules which only need the policy do not
 * drag the extension host in with them.
 */

import * as vscode from 'vscode';
import { normalizeRelayUrl } from '@sqowe/remote-protocol/host';
import { normalizeToolOutputLimit, REMOTE_CONFIG_SECTION, type RemoteSettings } from './settings';

/**
 * Read the Remote Control settings.
 *
 * The master switch and the auto-start are read as plain booleans: a value
 * that is not a boolean is not a boolean. The relay URL goes through its
 * normaliser, which refuses an address that is unusable — or one that would
 * carry the relay's token in the clear.
 *
 * `notifyOnFinish` is on unless it is `false`: a value that is not a boolean
 * falls back to the shipped default, not to something that switches the
 * notifications off.
 */
export function readRemoteSettings(): RemoteSettings {
  const config = vscode.workspace.getConfiguration(REMOTE_CONFIG_SECTION);
  return {
    enabled: config.get<boolean>('enabled', false) === true,
    relayUrl: normalizeRelayUrl(config.get<string>('relayUrl', '')),
    autoStart: config.get<boolean>('autoStart', false) === true,
    toolOutputLimit: normalizeToolOutputLimit(config.get('toolOutputLimit')),
    notifyOnFinish: config.get<boolean>('notifyOnFinish', true) !== false,
  };
}
