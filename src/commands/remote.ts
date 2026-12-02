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
 * Pair a phone.
 *
 * The code is shown in the chat panel as a QR code: the phone scans it with
 * its camera, and VS Code asks whether the phone may be paired. The code
 * lives five minutes and answers one request.
 */
export async function pairPhone(manager: RemoteManager): Promise<void> {
  const card = await manager.pairPhone();
  if (!card) return;
  // The code is shown in the chat panel, so the panel is brought forward:
  // a code nobody can see is a code nobody can scan.
  await vscode.commands.executeCommand('sqoweWingman.chat.focus');
}

/**
 * Manage the paired phones: list them, and revoke one.
 *
 * Revoking deletes the phone's key, so its next handshake fails, and the
 * device list is announced again — the relay closes the phone's connection
 * at once when it is dropped from the list.
 */
export async function manageRemoteDevices(manager: RemoteManager): Promise<void> {
  let devices;
  try {
    devices = await manager.listDevices();
  } catch (err) {
    // The list could not be read. The user is told, and nothing is changed.
    manager.logFailure(`the paired phones could not be read: ${String(err)}`);
    void vscode.window.showErrorMessage(
      'Sqowe Wingman: the paired phones could not be read. The details are in the output channel.',
    );
    return;
  }
  if (devices.length === 0) {
    void vscode.window.showInformationMessage(
      'Sqowe Wingman: no phone is paired with this computer yet.',
    );
    return;
  }
  const items = devices.map((device) => ({
    label: device.name,
    description:
      `${device.connected ? 'connected' : 'not connected'} · ` +
      `notifications ${device.push ? 'on' : 'off'}`,
    detail:
      `Paired ${formatWhen(device.pairedAt)} · ` +
      `last seen ${device.lastSeen !== undefined ? formatWhen(device.lastSeen) : 'never'}`,
    device,
  }));
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'Select a phone to revoke',
  });
  if (!picked) return;

  const confirmed = await vscode.window.showWarningMessage(
    `Revoke "${picked.label}"? The phone is disconnected and has to be paired again.`,
    { modal: true },
    'Revoke',
  );
  if (confirmed !== 'Revoke') return;

  let revoked: boolean;
  try {
    revoked = await manager.revokeDevice(picked.device.id);
  } catch (err) {
    manager.logFailure(`the phone could not be revoked: ${String(err)}`);
    void vscode.window.showErrorMessage(
      'Sqowe Wingman: the phone could not be revoked. The details are in the output channel.',
    );
    return;
  }
  if (!revoked) {
    // Another window may have revoked it while the list was open.
    void vscode.window.showInformationMessage(
      `Sqowe Wingman: "${picked.label}" is not paired with this computer any more.`,
    );
    return;
  }
  void vscode.window.showInformationMessage(
    `Sqowe Wingman: "${picked.label}" was revoked.`,
  );
}

/** A moment in time, in the user's own format. */
function formatWhen(when: number): string {
  try {
    return new Date(when).toLocaleString();
  } catch {
    return String(when);
  }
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
