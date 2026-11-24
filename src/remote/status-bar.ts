/**
 * RemoteStatusBar — the status-bar item that says Remote Control is running.
 *
 * The item exists **only while Remote Control runs** (design doc §6.1): with
 * the feature switched off there is nothing to say, and a permanent item
 * would be noise in every window.
 *
 * The device count and the click handler arrive with the pairing stage; until
 * then the item states the connection's state and nothing more.
 */

import * as vscode from 'vscode';
import type { RemoteSessionState } from './remote-session';

export class RemoteStatusBar implements vscode.Disposable {
  private readonly _item: vscode.StatusBarItem;

  constructor() {
    this._item = vscode.window.createStatusBarItem(
      'sqoweWingman.remote',
      vscode.StatusBarAlignment.Right,
      // To the left of the session-stats item (90) and the model item (91).
      89,
    );
    this._item.name = 'Sqowe Wingman Remote Control';
    this._item.text = '$(radio-tower) Remote';
    this._item.tooltip = 'Sqowe Wingman — Remote Control';
    // Clicking the item opens the device management — the one place where
    // the paired phones are listed and revoked.
    this._item.command = 'sqoweWingman.remoteDevices';
    this._item.hide();
  }

  /**
   * Show what the connection is doing.
   *
   * `off` hides the item — there is nothing to report.
   */
  public update(state: RemoteSessionState, detail?: string, connected = 0): void {
    if (state === 'off') {
      this._item.hide();
      return;
    }
    switch (state) {
      case 'connecting':
        this._item.text = '$(radio-tower) Remote: connecting';
        this._item.tooltip =
          'Sqowe Wingman — Remote Control is connecting to the relay.';
        break;
      case 'online':
        this._item.text = connected > 0
          ? `$(radio-tower) Remote: ${connected} connected`
          : '$(radio-tower) Remote: online';
        this._item.tooltip = connected > 0
          ? `Sqowe Wingman — Remote Control is connected; ${connected} phone(s) are connected.\n\n_Click to manage the paired phones._`
          : 'Sqowe Wingman — Remote Control is connected to the relay.\n\n_Click to manage the paired phones._';
        break;
      case 'error':
        this._item.text = '$(radio-tower) Remote: error';
        this._item.tooltip = new vscode.MarkdownString(
          'Sqowe Wingman — Remote Control could not connect.' +
            (detail ? `\n\n${detail}` : ''),
        );
        break;
    }
    this._item.show();
  }

  public dispose(): void {
    this._item.dispose();
  }
}
