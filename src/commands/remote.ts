/**
 * The Remote Control commands.
 *
 * Three of them, all hidden from the Command Palette while the master switch
 * is off (design doc §6.1): with the feature switched off there is nothing
 * for them to do, and the palette should not offer them.
 *
 * The commands own the **preconditions** — a relay to connect to and a token
 * to present — and the manager owns everything after that. What the user is
 * told about an outcome lives in the manager, so that a start from the
 * palette and a start from a settings change say the same thing.
 */

import * as vscode from 'vscode';
import {
  showStartOutcomeNotice,
  startOutcomeNotice,
  type RemoteManager,
} from '../remote/remote-manager';
import { readRemoteSettings } from '../remote/settings-host';

/**
 * Start Remote Control in this window.
 *
 * The window opens a room at the relay; the phone finds it through the
 * machine's device list.
 */
export async function startRemoteControl(manager: RemoteManager): Promise<void> {
  const settings = readRemoteSettings();
  const outcome = await manager.start(settings);
  showStartOutcomeNotice(startOutcomeNotice(outcome));
}

/**
 * Stop Remote Control in this window.
 *
 * The room is closed at the relay, so the phone sees the window go offline
 * at once rather than when the socket happens to die.
 */
export function stopRemoteControl(manager: RemoteManager): void {
  // The manager knows whether there was anything to stop — a session that
  // failed is still a session, and stopping it clears the failure.
  if (!manager.stop()) {
    void vscode.window.showInformationMessage(
      'Sqowe Wingman: Remote Control is not running.',
    );
    return;
  }
  void vscode.window.showInformationMessage('Sqowe Wingman: Remote Control stopped.');
}

/**
 * Set the relay token.
 *
 * The token is chosen by whoever deploys the relay, and it stops strangers
 * from opening rooms on somebody else's relay. It is stored in the secret
 * storage, never in the settings.
 */
export async function setRemoteRelayToken(manager: RemoteManager): Promise<void> {
  const token = await vscode.window.showInputBox({
    title: 'Sqowe Wingman — relay token',
    prompt: 'The token you chose for your own relay.',
    placeHolder: 'the relay token',
    password: true,
    ignoreFocusOut: true,
  });
  // undefined means the user dismissed the box — nothing is stored.
  if (token === undefined) return;
  const trimmed = token.trim();
  if (trimmed === '') {
    void vscode.window.showWarningMessage(
      'Sqowe Wingman: the relay token cannot be empty.',
    );
    return;
  }
  try {
    await manager.setToken(trimmed);
  } catch (err) {
    // The secret storage refused the write. The token is not saved, and the
    // user is told — a token that was only half stored is worse than none.
    void vscode.window.showErrorMessage(
      'Sqowe Wingman: the relay token could not be saved. The details are in the output channel.',
    );
    manager.logFailure(`the relay token could not be saved: ${String(err)}`);
    return;
  }
  void vscode.window.showInformationMessage(
    'Sqowe Wingman: the relay token is saved.',
  );
}
