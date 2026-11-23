/**
 * RemoteManager — the window's ownership of Remote Control.
 *
 * It sits between the extension and the {@link RemoteSession}: it holds the
 * machine id and the relay token, creates the session when the user starts
 * Remote Control, stops it when the master switch goes off, and turns what
 * the session reports into a status-bar item and a message the user can act
 * on.
 *
 * **The master switch.** `sqoweWingman.remote.enabled` is off by default, and
 * with it off there is no connection to any relay, no remote command, and no
 * status-bar item. Turning it off stops Remote Control in every open window
 * at once — each window watches the setting itself, and closing the
 * connection is the window's own business.
 *
 * **The token** lives in `SecretStorage`, never in the settings: the settings
 * are application-scoped and readable, the secret storage is neither.
 */

import * as vscode from 'vscode';
import { resolveMachineId } from './machine-id';
import { RemoteSession, type RemoteSessionState } from './remote-session';
import { RemoteStatusBar } from './status-bar';
import { REMOTE_SELF_HOSTING_URL } from './guide';
import { normalizeRelayUrl, type RemoteSettings } from './settings';
import { readRemoteSettings } from './settings-host';

/** Where the relay token is kept. */
export const REMOTE_TOKEN_SECRET_KEY = 'sqoweWingman.remote.relayToken';

/**
 * Where the self-hosting guide lives.
 *
 * Re-exported here, so that the modules that show it do not have to know
 * where it is defined.
 */
export { REMOTE_SELF_HOSTING_URL };

/** How the manager is set up. */
export interface RemoteManagerOptions {
  /** The extension's global storage directory — the machine id lives in it. */
  storageDir: string;
  /** Where the relay token is kept. */
  secrets: vscode.SecretStorage;
  /** The device ids to announce on every connection. */
  devices?: () => readonly string[];
  /** Where the manager's own lines go — the extension's output channel. */
  log?: (line: string) => void;
}

/** Why a start did not start anything. */
export type RemoteStartOutcome =
  /** The session is running. */
  | 'started'
  /** The session was already running. */
  | 'already-running'
  /** The master switch is off — Remote Control does not run. */
  | 'disabled'
  /** The world moved on while the start was waiting (a stop, or a setting). */
  | 'cancelled'
  /** No relay is configured. */
  | 'no-relay-url'
  /** No relay token is stored. */
  | 'no-token'
  /** The start failed — the secret storage, the storage directory, or the socket. */
  | 'failed';

/**
 * What to tell the user about a start that did not start.
 *
 * The same outcome reaches the user by two roads — the command they pressed,
 * and a settings change that stopped a running session — so the wording
 * lives in one place.
 */
export interface StartOutcomeNotice {
  message: string;
  severity: 'info' | 'warning' | 'error';
  /** The button to offer, when there is one worth offering. */
  action?: { label: string; kind: 'guide' | 'token' };
}

/**
 * What a start outcome means for the user.
 *
 * `undefined` means "nothing to say": the session started, it was already
 * running, or the start was cancelled because the user changed their mind.
 */
export function startOutcomeNotice(outcome: RemoteStartOutcome): StartOutcomeNotice | undefined {
  switch (outcome) {
    case 'started':
    case 'cancelled':
      return undefined;
    case 'already-running':
      return {
        message: 'Sqowe Wingman: Remote Control is already running in this window.',
        severity: 'info',
      };
    case 'disabled':
      return {
        message:
          'Sqowe Wingman: Remote Control is switched off. Turn it on in the settings first.',
        severity: 'info',
      };
    case 'no-relay-url':
      return {
        message:
          'Sqowe Wingman: Remote Control needs the address of your own relay — ' +
          'an `https://` address, or a plain `http://` one for a relay running on this ' +
          'computer. Every user runs their own; the setup guide says how.',
        severity: 'warning',
        action: { label: 'Open the setup guide', kind: 'guide' },
      };
    case 'no-token':
      return {
        message: "Sqowe Wingman: Remote Control needs your relay's token.",
        severity: 'warning',
        action: { label: 'Set Remote Relay Token', kind: 'token' },
      };
    case 'failed':
      return {
        message:
          'Sqowe Wingman: Remote Control could not start. The details are in the output channel.',
        severity: 'error',
      };
  }
}

/** Show what a start outcome means, and act on the button it offers. */
export function showStartOutcomeNotice(notice: StartOutcomeNotice | undefined): void {
  if (!notice) return;
  const label = notice.action?.label;
  const shown =
    notice.severity === 'error'
      ? label
        ? vscode.window.showErrorMessage(notice.message, label)
        : vscode.window.showErrorMessage(notice.message)
      : notice.severity === 'warning'
        ? label
          ? vscode.window.showWarningMessage(notice.message, label)
          : vscode.window.showWarningMessage(notice.message)
        : label
          ? vscode.window.showInformationMessage(notice.message, label)
          : vscode.window.showInformationMessage(notice.message);
  void shown.then((choice) => {
    if (!notice.action || choice !== notice.action.label) return;
    if (notice.action.kind === 'guide') {
      void vscode.env.openExternal(vscode.Uri.parse(REMOTE_SELF_HOSTING_URL));
      return;
    }
    void vscode.commands.executeCommand('sqoweWingman.remoteSetToken');
  });
}

/**
 * The window's Remote Control.
 *
 * One manager per extension host; one session per window.
 */
export class RemoteManager implements vscode.Disposable {
  private readonly _options: RemoteManagerOptions;
  private readonly _statusBar = new RemoteStatusBar();
  private _session?: RemoteSession;
  private _machineId?: string;
  /** The relay address the running session was started with. */
  private _startedWithUrl = '';
  /**
   * Bumped whenever the world changes under a pending start.
   *
   * The token is read from the secret storage, which is asynchronous, and a
   * start that comes back after a stop — or after the master switch went off,
   * or after the relay's address changed — must not open a connection. The
   * generation is how it knows.
   */
  private _generation = 0;
  /** The start in flight, so that two of them cannot overlap. */
  private _starting?: Promise<RemoteStartOutcome>;
  /** The settings the manager last acted on. */
  private _intent?: RemoteSettings;
  /**
   * Whether Remote Control is wanted in this window.
   *
   * Not the same as "a session is running": a session can be replaced — the
   * relay's address changed — and the replacement is wanted even when the
   * auto-start is off, because the user asked for Remote Control in the
   * first place.
   */
  private _wanted = false;

  constructor(options: RemoteManagerOptions) {
    this._options = options;
  }

  /** The machine id of this profile — the same in every window. */
  public get machineId(): string {
    if (this._machineId === undefined) {
      this._machineId = resolveMachineId(this._options.storageDir);
    }
    return this._machineId;
  }

  /** The session, while Remote Control runs. */
  public get session(): RemoteSession | undefined {
    return this._session;
  }

  /** What the connection is doing. */
  public get state(): RemoteSessionState {
    return this._session?.state ?? 'off';
  }

  /** Whether Remote Control is running in this window. */
  public get running(): boolean {
    return this._session?.running === true;
  }

  /**
   * Start Remote Control in this window.
   *
   * The two preconditions are checked here rather than in the command, so
   * that the auto-start path cannot skip them: there must be a relay to
   * connect to, and a token to present.
   *
   * The master switch is checked here too — the command's `when` clause only
   * hides it from the Command Palette, and a command is still reachable
   * through `executeCommand` and through a keybinding.
   *
   * Two starts never overlap: the second waits for the first, and then finds
   * the session the first created.
   */
  public async start(settings: RemoteSettings): Promise<RemoteStartOutcome> {
    // The user asked for Remote Control in this window.
    this._wanted = true;
    // The settings this start is for become the intent: a later change to
    // the relay's address cancels it, so that a start waiting for the token
    // cannot connect to an address the user has already replaced.
    this._intent = settings;
    // The generation is taken **here**, at the moment the user asked — not
    // inside the start itself. The start runs on a microtask, and a stop
    // that happens in between has to be able to cancel it.
    const generation = this._generation;
    const previous = this._starting ?? Promise.resolve<RemoteStartOutcome>('started');
    const run = previous
      .catch(() => 'started' as RemoteStartOutcome)
      .then(() => this._startNow(settings, generation));
    this._starting = run;
    try {
      return await run;
    } catch (err) {
      // A start that was cancelled — by a stop, a dispose, or the master
      // switch going off — must not report a failure and must not touch the
      // status bar: the world has moved on, and the user has already said
      // what they wanted.
      if (generation !== this._generation) return 'cancelled';
      // A start that failed leaves nothing behind: a half-installed session
      // would report "already running" while nothing is connected.
      this._clearSession();
      this._statusBar.update('error', String(err));
      this._options.log?.(`[remote] the start failed: ${String(err)}`);
      return 'failed';
    } finally {
      if (this._starting === run) this._starting = undefined;
    }
  }

  /** The start itself, once it has the lock. */
  private async _startNow(
    settings: RemoteSettings,
    generation: number,
  ): Promise<RemoteStartOutcome> {
    if (!settings.enabled) return 'disabled';
    // The world may have moved on while this start waited for the lock.
    if (generation !== this._generation) return 'cancelled';

    // The address is normalised here as well as in the settings reader: an
    // unusable address — or one that would carry the token in the clear —
    // must not become a connection, whoever asked for it.
    const relayUrl = normalizeRelayUrl(settings.relayUrl);
    if (relayUrl === '') return 'no-relay-url';

    // A session that failed cannot be reused: its token and its address were
    // fixed when it was created, and the reason it failed — a wrong token, a
    // relay that is too old — is exactly what the user has just corrected.
    if (this._session && this._session.state === 'error') {
      this._session.dispose();
      this._session = undefined;
      this._startedWithUrl = '';
    }
    // A session for a **different** relay cannot be reused either: the token
    // is presented to that relay, and the user has asked for another one.
    if (this._session && this._startedWithUrl !== relayUrl) {
      this._clearSession();
    }
    if (this._session) {
      this._session.start();
      return 'already-running';
    }

    const token = await this._options.secrets.get(REMOTE_TOKEN_SECRET_KEY);
    // The world may have moved on while the secret was being read: a stop, a
    // dispose, the master switch going off, or the relay's address changing.
    if (generation !== this._generation) return 'cancelled';
    if (this._session) return 'already-running';
    if (!token) return 'no-token';

    const session = new RemoteSession({
      machineId: this.machineId,
      relayUrl,
      token,
      devices: this._options.devices ?? (() => []),
      events: {
        onStateChange: (state, detail) => this._statusBar.update(state, detail),
        onFatal: (reason, detail) => this._onFatal(reason, detail),
      },
      log: this._options.log,
    });
    this._session = session;
    this._startedWithUrl = relayUrl;
    try {
      session.start();
    } catch (err) {
      // The session could not even begin. It is removed, so that the next
      // start is a fresh one rather than a half-started session.
      this._clearSession();
      throw err;
    }
    return 'started';
  }

  /** Drop the session, whatever state it is in. */
  private _clearSession(): void {
    const session = this._session;
    this._session = undefined;
    this._startedWithUrl = '';
    if (session) {
      try {
        session.dispose();
      } catch {
        // The session is going away anyway.
      }
    }
  }

  /**
   * Bring this window in line with the settings.
   *
   * Called when the settings change, and once when the extension activates:
   * with the feature switched off, Remote Control stops; with it switched on
   * and the auto-start on, it starts.
   *
   * A session that is already running is only disturbed when the relay
   * address changes — the session connects to one address, and the other
   * settings do not affect the connection.
   */
  public async applySettings(settings: RemoteSettings): Promise<void> {
    const previous = this._intent;
    this._intent = settings;
    try {
      if (!settings.enabled) {
        this.stop();
        return;
      }
      // The relay's address changed: whatever is running — or waiting to
      // run — was for the **old** address, and must not be kept.
      const urlChanged = previous !== undefined && previous.relayUrl !== settings.relayUrl;
      if (urlChanged) {
        this._generation += 1;
        this._clearSession();
      }
      if (this._session) return;
      // Remote Control is wanted in this window — either because the user
      // asked for it, or because the auto-start is on. A session that was
      // replaced keeps being wanted: the user did not ask for it to stop.
      if (this._wanted || settings.autoStart) {
        showStartOutcomeNotice(startOutcomeNotice(await this.start(settings)));
      }
    } catch (err) {
      // A failure here is never fatal — the window simply has no Remote
      // Control running, and the user is told what happened.
      this._options.log?.(`[remote] the settings could not be applied: ${String(err)}`);
      this._statusBar.update('error', String(err));
    }
  }

  /**
   * Stop Remote Control in this window.
   *
   * The room is closed at the relay, so the phone sees the window go offline
   * at once rather than when the socket happens to die.
   *
   * A start that is waiting for the token is cancelled: it must not open a
   * connection after the user stopped Remote Control.
   *
   * Returns whether there was anything to stop.
   */
  public stop(): boolean {
    // The user does not want Remote Control in this window any more.
    this._wanted = false;
    this._generation += 1;
    const session = this._session;
    this._session = undefined;
    this._startedWithUrl = '';
    if (session) {
      try {
        session.dispose();
      } catch {
        // The session is going away anyway.
      }
    }
    this._statusBar.update('off');
    return session !== undefined;
  }

  /**
   * Store the relay token.
   *
   * A session captures the token when it is created, so a token that has
   * just been replaced is not the one the session would present on its next
   * reconnect. When Remote Control is running — or wanted — the session is
   * therefore replaced, so that the new token is the one in use.
   */
  public async setToken(token: string): Promise<void> {
    await this._options.secrets.store(REMOTE_TOKEN_SECRET_KEY, token);
    if (!this._session && !this._wanted) return;
    this._generation += 1;
    this._clearSession();
    // The settings the manager last acted on are the ones the session is
    // restarted with — the address the user configured, not a fresh guess.
    const settings = this._intent ?? readRemoteSettings();
    showStartOutcomeNotice(startOutcomeNotice(await this.start(settings)));
  }

  /** The stored relay token, or an empty string. */
  public async getToken(): Promise<string> {
    return (await this._options.secrets.get(REMOTE_TOKEN_SECRET_KEY)) ?? '';
  }

  /** Write a line into the output channel — for the failures the user cannot see. */
  public logFailure(line: string): void {
    this._options.log?.(`[remote] ${line}`);
  }

  public dispose(): void {
    this.stop();
    this._statusBar.dispose();
  }

  /**
   * A failure that retrying cannot fix.
   *
   * Both of these need the user (or the operator of the relay) to do something
   * first, so the session stops rather than reconnecting for ever.
   */
  private _onFatal(reason: 'no-relay-url' | 'unauthorized' | 'old-relay', detail?: string): void {
    this._options.log?.(`[remote] stopped: ${reason}${detail ? ` — ${detail}` : ''}`);
    switch (reason) {
      case 'unauthorized':
        void vscode.window
          .showWarningMessage(
            'Sqowe Wingman: the relay refused the token. Check the token and set it again.',
            'Set Remote Relay Token',
          )
          .then((choice) => {
            if (choice === 'Set Remote Relay Token') {
              void vscode.commands.executeCommand('sqoweWingman.remoteSetToken');
            }
          });
        return;
      case 'old-relay':
        void vscode.window
          .showWarningMessage(
            'Sqowe Wingman: your relay is older than this version of Wingman — update it.',
            'Open the setup guide',
          )
          .then((choice) => {
            if (choice === 'Open the setup guide') {
              void vscode.env.openExternal(vscode.Uri.parse(REMOTE_SELF_HOSTING_URL));
            }
          });
        return;
      case 'no-relay-url':
        void vscode.window.showWarningMessage(
          'Sqowe Wingman: Remote Control has no relay to connect to.',
        );
        return;
    }
  }
}
