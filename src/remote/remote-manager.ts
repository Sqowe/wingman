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
import {
  resolveMachineId,
  RemoteSession,
  DeviceStore,
  isDeviceSecret,
  PairingManager,
  PushStore,
  isPushSecret,
  PushSender,
  PushNotifier,
  normalizeRelayUrl,
  type PairingCard,
  type RemoteSessionState,
  type RemoteUiProvider,
} from '@sqowe/remote-protocol/host';
import { RemoteStatusBar } from './status-bar';
import { REMOTE_SELF_HOSTING_URL } from './guide';
import type { RemoteSettings } from './settings';
import { readRemoteSettings } from './settings-host';
import { ViewHub, type RemoteHostBridge } from './view-hub';
import { WINGMAN_PAIRING_APP_NAME, WINGMAN_PUSH_WORDING, wingmanComputerName } from './kit-options';
import type { PairingCodeMessage } from '../shared/messages';
import { webcrypto } from 'node:crypto';
import type { RemoteCrypto } from '@sqowe/remote-protocol';

/** What the management list shows about a paired phone. */
export interface RemoteDeviceInfo {
  id: string;
  name: string;
  pairedAt: number;
  lastSeen?: number;
  connected: boolean;
  /** Whether the phone gets push notifications — it has a subscription (§9). */
  push: boolean;
}

/** Where the relay token is kept. */
export const REMOTE_TOKEN_SECRET_KEY = 'sqoweWingman.remote.relayToken';

/** The button the master switch's notification offers. */
export const FORGET_PAIRED_DEVICES = 'Forget paired devices';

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
  /** Show a pairing code in the transcript. */
  showPairingCode?: (card: PairingCodeMessage) => void;
  /**
   * The host's half of the phone's channel — the webview provider.
   *
   * The provider is the only part of the extension that knows how to answer
   * a message from a phone; without it there are no phones.
   */
  bridge?: RemoteHostBridge;
  /** The phone page's UI — the bundle the extension delivers. */
  ui?: RemoteUiProvider;
  /** The version of the extension — what the phone is told the UI is. */
  version?: string;
  /**
   * The window's active folder — the room's name is its name (§5.4).
   *
   * Read at every greeting: the active folder can change while the room
   * lives on. Without it, the first workspace folder is used.
   */
  activeFolder?: () => string | undefined;
  /**
   * Whether the VS Code window has the focus — `vscode.window.state.focused`
   * unless a test says otherwise. A push is not sent while it has (§9).
   */
  windowFocused?: () => boolean;
  /** The push sender — `web-push` unless a test gives its own. */
  pushSender?: PushSender;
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
  /** The paired phones could not be read — the list must not be announced. */
  | 'device-list-unavailable'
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
    case 'device-list-unavailable':
      return {
        message:
          'Sqowe Wingman: the paired phones could not be read, so Remote Control was not started. ' +
          'The details are in the output channel.',
        severity: 'error',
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
 * The pairing card as the chat view shows it.
 *
 * The kit reports the card as its own type; the view's message is the same
 * card under Wingman's message type. A state the kit adds and the view does
 * not know fails to compile here.
 */
export function pairingCodeMessage(card: PairingCard): PairingCodeMessage {
  return { type: 'pairingCode', ...card };
}

/**
 * The window's Remote Control.
 *
 * One manager per extension host; one session per window.
 */
export class RemoteManager implements vscode.Disposable {
  private readonly _options: RemoteManagerOptions;
  private readonly _statusBar = new RemoteStatusBar();
  /** The phones paired with this machine — shared by every window. */
  private readonly _devices: DeviceStore;
  /** The machine's push key pair and the phones' subscriptions — shared too. */
  private readonly _push: PushStore;
  /** The push notifications of the running session. */
  private _notifier?: PushNotifier;
  /** How to stop hearing the provider's push moments. */
  private _pushMoments?: { dispose(): void };
  private _session?: RemoteSession;
  private _pairing?: PairingManager;
  /** The phones' side of the session — created with the session. */
  private _hub?: ViewHub;
  private _machineId?: string;
  /** The relay address the running session was started with. */
  private _startedWithUrl = '';
  /** The devices the relay has told us are connected. */
  private readonly _connected = new Set<string>();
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
    // The store's lock lives beside the machine id: the two windows of a
    // profile keep each other out of the device list.
    this._devices = new DeviceStore(options.secrets, options.storageDir, {
      log: (line) => options.log?.(`[remote] ${line}`),
    });
    // The same directory: every window of the profile makes the key pair
    // under the same lock, and keeps the subscriptions under it.
    this._push = new PushStore(options.secrets, options.storageDir, {
      log: (line) => options.log?.(line),
    });
    // The device list belongs to the machine, not to a window: a change made
    // in one window has to reach the others. The secret storage is shared by
    // every window of the profile, and its change event is how they hear
    // about each other.
    this._secretsSubscription = options.secrets.onDidChange((event) => {
      // Only the device list matters here. The relay token lives in the same
      // secret storage, and reloading the list for it would be a read for
      // nothing — and an announcement of a list that did not change.
      //
      // A **device's key** matters too: a revocation deletes the key first
      // and the list afterwards, so a window that died in between would
      // leave the other windows holding a revoked phone — and announcing it
      // to the relay, which would keep the phone connected.
      const key = (event as { key?: string } | undefined)?.key;
      // Another window changed the push key pair — Forget, say: the cached
      // one is not the machine's any more.
      if (key === undefined || isPushSecret(key)) this._push.invalidate();
      if (key !== undefined && !isDeviceSecret(key)) return;
      if (this._intent?.enabled !== true) {
        // Remote Control is off, and no remote code reads anything while it
        // is off. The cached list is dropped instead, so that it is read
        // afresh when it is next needed — a start reads it anyway.
        void this._devices.invalidate();
        return;
      }
      void this._devices.reload().catch((err) => {
        this._handleStoreFailure(err);
      });
    });
    // The list the relay knows has to follow the list the store holds: a
    // phone that was revoked, or one that another window paired, has to be
    // announced at once — the relay closes a phone it no longer allows.
    this._devicesSubscription = this._devices.onDidChange(() => {
      void this._announceDevices();
    });
  }

  private readonly _secretsSubscription: vscode.Disposable;
  private readonly _devicesSubscription: { dispose(): void };
  /** The device ids that were last announced — the list only changes once. */
  private _announcedIds?: string;
  /** The device ids that were last announced, as a set. */
  private _announced = new Set<string>();
  /**
   * The announcements, one after another.
   *
   * Two announcements at the same moment would race — the second would find
   * the list already changed, and the bookkeeping would describe a list the
   * relay never had.
   */
  private _announcements: Promise<unknown> = Promise.resolve();

  /** The phones paired with this machine. */
  public get devices(): DeviceStore {
    return this._devices;
  }

  /** The machine's push key pair and the phones' subscriptions. */
  public get push(): PushStore {
    return this._push;
  }

  /** How many phones the relay has told us are connected. */
  public get connectedCount(): number {
    return this._connected.size;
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

    // A session that is running for this very relay is the answer already:
    // nothing is read and nothing changes. The list it announces is kept
    // current by the store's own notifications.
    if (this._session && this._session.state !== 'error' && this._startedWithUrl === relayUrl) {
      this._session.start();
      return 'already-running';
    }

    // The paired phones have to be read **before** the session announces the
    // device list: a window that starts with an empty cache would announce an
    // empty list, and the relay would drop every paired phone at once. The
    // read is **forced** — a cached list is not proof of what is stored now.
    try {
      await this._devices.reload();
    } catch (err) {
      // The list is unknown now — whichever start asked for it. A session
      // that is still there, whatever start it belongs to, must not go on
      // announcing a list this window no longer knows: a revoked phone would
      // stay admitted. The caller reports the failure, so the suspension
      // itself is quiet; for a stopped window there is no session to stop.
      // Whether **this** start is still wanted is decided first: the
      // suspension below moves the generation on by itself.
      const cancelled = generation !== this._generation;
      if (this._session && this._devices.unavailable) this._suspendForDeviceList(false);
      // A start that was cancelled while the list was read reports nothing
      // more: the user has already said what they want.
      if (cancelled) return 'cancelled';
      this._options.log?.(
        `[remote] the paired phones could not be read — Remote Control was not started: ${String(err)}`,
      );
      return 'device-list-unavailable';
    }
    // The world may have moved on while the list was read — a stop, the
    // master switch going off, a newer start. Nothing after this point may
    // happen for a start that is no longer wanted: not the session's
    // cleanup, and not the read of the relay token.
    if (generation !== this._generation) return 'cancelled';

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
    // dispose, the master switch going off, the relay's address changing —
    // or the device list that could not be read.
    if (generation !== this._generation) return 'cancelled';
    if (this._session) return 'already-running';
    if (!token) return 'no-token';
    // The list must be readable at the moment the session is created: the
    // session announces it, and an announcement of a list this window does
    // not know is worse than no session at all.
    if (this._devices.unavailable) return 'device-list-unavailable';

    const session = new RemoteSession({
      machineId: this.machineId,
      relayUrl,
      token,
      // `undefined` while the list is not known: the relay then keeps the
      // list it has, instead of being told that no phone is paired.
      devices: () => (this._devices.unavailable ? undefined : this._devices.cachedIds()),
      // The relay's list is the truth about what the relay allows, and it
      // is only known from a list that was **sent**. The bookkeeping below
      // follows the relay, never the other way round: a list that was
      // never sent is not a list the relay has (§6.1).
      onAnnounced: (devices) => {
        this._announced = new Set(devices);
        this._announcedIds = [...devices].join(',');
      },
      events: {
        onStateChange: (state, detail) => {
          if (state !== 'online') {
            // The connection is gone, or on its way: the roster of connected
            // phones is not known any more. The `deviceLeft` events of the
            // phones that went while the connection was down are missed, so
            // the roster starts empty on every new connection.
            this._connected.clear();
            // What the relay was told belongs to the connection that told it:
            // the next connection is told the list when it opens, and the
            // first change after that is announced whatever it was before.
            this._announcedIds = undefined;
            this._announced = new Set();
            // The relay closes every phone with the host's connection, and
            // says no `deviceLeft` for them: the phones' sessions end here,
            // or the host would go on encrypting the room for nobody. The
            // phones start new sessions when the room is back (§5.4).
            this._hub?.disconnectAll('the relay connection dropped');
            // The relay forgets this window's pairing channels with the
            // connection, and tells a phone that comes looking for one that
            // the code is gone: the codes on screen end here too.
            this._pairing?.onConnectionLost();
          }
          this._statusBar.update(state, detail, this.connectedCount);
        },
        onFatal: (reason, detail) => this._onFatal(reason, detail),
        onDeviceJoined: (_room, device) => {
          this._connected.add(device);
          this._statusBar.update(this.state, undefined, this.connectedCount);
          void this._devices.touch(device, Date.now()).catch((err) => {
            this._onTouchFailed(err);
          });
        },
        onDeviceLeft: (_room, device) => {
          this._connected.delete(device);
          // The phone's session goes with the connection: the host must
          // not go on encrypting room traffic for a device that is not
          // there any more.
          this._hub?.disconnect(device, 'the phone left the room');
          this._statusBar.update(this.state, undefined, this.connectedCount);
        },
        onFrame: (_room, device, ct) => {
          // A frame from a phone. The relay tags it with the device the
          // connection belongs to, so the hub knows whose it is.
          if (!device) return;
          void this._hub?.onFrame(device, ct);
        },
        onPairFrame: (pairId, ct) => {
          void this._pairing?.onFrame(pairId, ct);
        },
      },
      log: this._options.log,
    });
    this._session = session;
    this._startedWithUrl = relayUrl;
    // The push notifications of this session: the room and the relay are
    // its, and it ends with it (§9).
    const notifier = new PushNotifier({
      store: this._push,
      sender: this._options.pushSender ?? new PushSender({ log: (line) => this._options.log?.(line) }),
      room: session.roomId,
      // The link names the machine as well as the room: a phone paired with
      // several computers must open this one (adoption document §4).
      machine: this.machineId,
      roomName: () => this._roomName(),
      relayBase: relayUrl,
      wording: WINGMAN_PUSH_WORDING,
      deviceIds: () => (this._devices.unavailable ? [] : this._devices.cachedIds()),
      windowFocused: () => (this._options.windowFocused ?? (() => vscode.window.state.focused))(),
      phoneVisible: () => this._hub?.anyPhoneVisible === true,
      notifyOnFinish: () => this._intent?.notifyOnFinish ?? settings.notifyOnFinish,
      log: (line) => this._options.log?.(line),
    });
    this._notifier = notifier;
    this._pushMoments =
      this._options.bridge?.onPushMoment?.((moment) => {
        if (this._notifier !== notifier) return;
        void notifier.notify(moment.kind, moment.expiresAt);
      }) ?? undefined;
    // The phones' side of the session: it lives with the session, because
    // the room belongs to it (§5.4).
    this._hub = new ViewHub({
      crypto: webcrypto as unknown as RemoteCrypto,
      room: session.roomId,
      roomName: () => this._roomName(),
      version: this._options.version ?? '',
      devices: this._devices,
      send: (deviceId, ct) => session.sendFrame(deviceId, ct),
      bridge: this._options.bridge ?? {
        catchupStatus: () => [],
        catchupMessages: async () => null,
        catchupDialogs: () => [],
        handleRemoteClientMessage: () => undefined,
        setPhoneChannel: () => undefined,
      },
      ...(this._options.ui ? { ui: this._options.ui } : {}),
      push: notifier,
      log: (line) => this._options.log?.(line),
    });
    // The cap the user set **last**: a change made while this start waited
    // for the list or the token is in the intent, not in the settings the
    // start was asked with.
    this._hub.toolOutputLimit = this._intent?.toolOutputLimit ?? settings.toolOutputLimit;
    // The provider posts to the phones through the hub.
    this._options.bridge?.setPhoneChannel(this._hub);
    const computerName = wingmanComputerName();
    this._pairing = new PairingManager({
      crypto: webcrypto as unknown as RemoteCrypto,
      machine: this.machineId,
      // What the phone shows for this pairing — "Sqowe Wingman — MacBook" —
      // among the computers it is paired with (adoption document §4).
      appName: WINGMAN_PAIRING_APP_NAME,
      ...(computerName !== undefined ? { computerName } : {}),
      relayUrl,
      store: this._devices,
      // The same path as every other announcement: a pairing's list has
      // usually been announced by the store's own notification already, and
      // the relay is not told it twice. What matters to the pairing is
      // whether the relay **has** the list — and that is what this answers.
      announceDevices: () => this._announceDevices(session),
      openChannel: (pairId) => session.openPairingChannel(pairId),
      closeChannel: (pairId) => session.closePairingChannel(pairId),
      sendFrame: (pairId, ct) => session.sendPairFrame(pairId, ct),
      show: (card) => this._options.showPairingCode?.(pairingCodeMessage(card)),
      approve: (deviceName) => this._approveDevice(deviceName),
      onStoreFailure: (err) => this._handleStoreFailure(err),
      log: (line) => this._options.log?.(`[remote] ${line}`),
    });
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

  /**
   * Ask the user whether a phone may be paired.
   *
   * A modal: the decision is a security one, and the developer is at the
   * computer when pairing. The name the phone sent is shown — it is what the
   * phone calls itself, so it is a hint and not an identity.
   */
  private async _approveDevice(deviceName: string): Promise<boolean> {
    const choice = await vscode.window.showWarningMessage(
      `Pair "${deviceName}" with this computer?`,
      {
        modal: true,
        // What a paired phone can do, plainly: the approval is a security
        // decision, and "answer your questions" would hide the part that
        // matters — a permission prompt answered from the phone lets a
        // command run here.
        detail:
          'A paired phone can read the conversation, send prompts to the agent, stop it, and ' +
          'answer its questions and permission prompts — including allowing commands to run ' +
          'on this computer. Allow only a phone you own.',
      },
      'Allow',
      'Deny',
    );
    return choice === 'Allow';
  }

  /**
   * Begin a pairing attempt: a secret, a QR code, and a channel at the relay.
   *
   * Returns the code that was shown, or null when the relay refused the
   * channel.
   */
  public async pairPhone(): Promise<PairingCodeMessage | null> {
    const session = this._session;
    const pairing = this._pairing;
    if (!session || !pairing) {
      void vscode.window.showWarningMessage(
        'Sqowe Wingman: start Remote Control before pairing a phone.',
      );
      return null;
    }
    // The channel has to be announced at the relay, and a frame sent on a
    // socket that is not open is lost — so the pairing waits for the
    // connection.
    if (!(await session.whenOnline())) {
      void vscode.window.showWarningMessage(
        'Sqowe Wingman: the relay connection is not up yet. The details are in the output channel.',
      );
      return null;
    }
    // The world may have moved on while we waited: the session may have been
    // replaced, or stopped.
    if (this._session !== session || this._pairing !== pairing) {
      void vscode.window.showWarningMessage(
        'Sqowe Wingman: Remote Control was restarted while the phone was being paired. Try again.',
      );
      return null;
    }
    let card: PairingCard | null;
    try {
      card = await pairing.begin();
    } catch (err) {
      // The QR code, the crypto or the display may fail. The details go to
      // the output channel; the user is told that the pairing did not start.
      this._options.log?.(`[remote] the pairing could not be started: ${String(err)}`);
      void vscode.window.showErrorMessage(
        'Sqowe Wingman: the pairing code could not be created. The details are in the output channel.',
      );
      return null;
    }
    if (!card) {
      void vscode.window.showErrorMessage(
        'Sqowe Wingman: the relay refused the pairing channel. The details are in the output channel.',
      );
      return null;
    }
    return pairingCodeMessage(card);
  }

  /**
   * The device list could not be read or changed.
   *
   * Every failure of the store goes through here: the list is not known, and
   * a window that goes on announcing a list it cannot vouch for would drop
   * every paired phone — and keep a revoked one admitted.
   */
  private _handleStoreFailure(err: unknown): void {
    this._options.log?.(`[remote] the paired phones could not be read: ${String(err)}`);
    this._suspendForDeviceList();
  }

  /**
   * "Last seen" could not be recorded.
   *
   * A timestamp is not a reason to stop Remote Control: the write may simply
   * have waited too long for another window's lock, and the list itself is
   * still known. Only when the failure left the list **unknown** is it read
   * again — and only a read that fails as well stops Remote Control, as any
   * other failure to read the list does.
   */
  private _onTouchFailed(err: unknown): void {
    this._options.log?.(
      `[remote] when the phone was last seen could not be recorded: ${String(err)}`,
    );
    if (!this._devices.unavailable) return;
    void this._devices.reload().catch((reloadErr) => {
      this._handleStoreFailure(reloadErr);
    });
  }

  /**
   * Stop, because the paired phones could not be read.
   *
   * The window must not go on announcing a list it no longer knows: a phone
   * that was revoked would stay admitted. Remote Control stays stopped until
   * it is started again — by the user, or by a settings change while it is
   * still wanted — and every start reads the list afresh.
   */
  private _suspendForDeviceList(notify = true): void {
    // A start that is **pending** is cancelled as well: it would announce
    // the list this window no longer knows — a revoked phone, or a phone
    // that was never paired.
    this._generation += 1;
    const hadSession = this._session !== undefined;
    // The session is **disposed**, not merely forgotten: its socket and its
    // timers would otherwise stay alive, and the old session would go on
    // announcing the cached list — which is the very thing this is about.
    this._clearSession();
    this._connected.clear();
    if (!hadSession) return;
    this._statusBar.update('error', 'the paired phones could not be read');
    if (!notify) return;
    void vscode.window.showWarningMessage(
      'Sqowe Wingman: the paired phones could not be read, so Remote Control was stopped. ' +
        'The details are in the output channel.',
    );
  }

  /**
   * The paired phones, with when they were last seen.
   *
   * A phone the relay has told us about is connected *now*; the stored
   * "last seen" is only a hint.
   *
   * The **key** is not part of this: it belongs to the store and to the
   * pairing, and the management list has no use for it.
   */
  public async listDevices(): Promise<RemoteDeviceInfo[]> {
    const devices = await this._devices.list();
    const push = await Promise.all(devices.map((d) => this._push.hasSubscription(d.id)));
    return devices.map((d, i) => ({
      id: d.id,
      name: d.name,
      pairedAt: d.pairedAt,
      ...(d.lastSeen !== undefined ? { lastSeen: d.lastSeen } : {}),
      connected: this._connected.has(d.id),
      push: push[i] === true,
    }));
  }

  /**
   * Revoke a phone.
   *
   * Its key is deleted, so its next handshake fails, and the device list is
   * announced again — the relay closes the phone's connection at once when it
   * is dropped from the list.
   */
  public async revokeDevice(id: string): Promise<boolean> {
    let removed: boolean;
    try {
      removed = await this._devices.remove(id);
    } catch (err) {
      // The list is not known any more: Remote Control stops rather than
      // announcing a list it cannot vouch for. The caller reports the
      // failure, so the suspension itself is quiet.
      this._options.log?.(`[remote] the phone could not be revoked: ${String(err)}`);
      this._suspendForDeviceList(false);
      throw err;
    }
    // The subscription goes with the phone, whether the list still named it
    // or not: a revoked phone is not sent to (§9). A failure is logged — the
    // key is gone, and a subscription without one is never read (push-store).
    await this._push.deleteSubscription(id).catch((err: unknown) => {
      this._options.log?.(`[remote] the push subscription of ${id} could not be deleted: ${String(err)}`);
    });
    if (!removed) return false;
    this._connected.delete(id);
    this._statusBar.update(this.state, undefined, this.connectedCount);
    // The list is announced by the store's change subscription — the same
    // way an addition is, and the same way another window's change is.
    return true;
  }

  /** Drop the session, whatever state it is in. */
  private _clearSession(): void {
    const session = this._session;
    this._session = undefined;
    this._startedWithUrl = '';
    this._connected.clear();
    this._endPush();
    // The phones' side goes with the session: the room it belongs to is
    // gone, and a phone's session with it.
    if (this._hub) {
      this._hub.dispose();
      this._hub = undefined;
      this._options.bridge?.setPhoneChannel(undefined);
    }
    if (this._pairing) {
      this._pairing.dispose();
      this._pairing = undefined;
    }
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
  /**
   * The cap on a tool's output in the phones' copy.
   *
   * It applies to a running session too: a change reaches the phones that
   * are connected without a reconnect. Nothing is started or stopped.
   */
  public setToolOutputLimit(limit: number): void {
    if (this._intent) this._intent = { ...this._intent, toolOutputLimit: limit };
    if (this._hub) this._hub.toolOutputLimit = limit;
  }

  /**
   * Whether a finished run is a notification. Read at every notice, so a
   * change applies to the running session at once (§9).
   */
  public setNotifyOnFinish(on: boolean): void {
    if (this._intent) this._intent = { ...this._intent, notifyOnFinish: on };
  }

  public async applySettings(settings: RemoteSettings): Promise<void> {
    const previous = this._intent;
    this._intent = settings;
    try {
      if (!settings.enabled) {
        this.stop();
        // Switched off **now** — not merely off when the window opened. The
        // paired phones are kept, and the user is offered to forget them.
        if (previous?.enabled === true) {
          void this._offerToForget().catch((err) => {
            this._options.log?.(`[remote] forgetting the paired phones failed: ${String(err)}`);
          });
        }
        return;
      }
      // The relay's address changed: whatever is running — or waiting to
      // run — was for the **old** address, and must not be kept.
      const urlChanged = previous !== undefined && previous.relayUrl !== settings.relayUrl;
      if (urlChanged) {
        this._generation += 1;
        this._clearSession();
      }
      this.setToolOutputLimit(settings.toolOutputLimit);
      this.setNotifyOnFinish(settings.notifyOnFinish);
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
    this._connected.clear();
    this._endPush();
    // The phones' side goes with the session: the room it belongs to is
    // gone, and a phone's session with it.
    if (this._hub) {
      this._hub.dispose();
      this._hub = undefined;
      this._options.bridge?.setPhoneChannel(undefined);
    }
    if (this._pairing) {
      this._pairing.dispose();
      this._pairing = undefined;
    }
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

  /**
   * Offer to forget the paired phones — the master switch has just gone off.
   *
   * The phones are kept, so that turning Remote Control back on restores
   * them; the notification offers the other choice. Every window hears the
   * switch go off, and the offer is made **once**, in the window the user is
   * looking at. With nothing stored there is nothing to offer.
   */
  private async _offerToForget(): Promise<void> {
    if (!vscode.window.state.focused) return;
    if (!(await this._hasRemoteData())) return;
    const choice = await vscode.window.showInformationMessage(
      'Sqowe Wingman: Remote Control is off. The paired phones are kept, so turning it back on ' +
        'restores them. "Forget paired devices" removes their keys, their notifications and the ' +
        'relay token from this computer.',
      FORGET_PAIRED_DEVICES,
    );
    if (choice !== FORGET_PAIRED_DEVICES) return;
    // The notification stays until it is answered, and the switch may have
    // gone back on in the meantime: a running Remote Control is not taken
    // apart from under the user by an old notification.
    if (this._intent?.enabled === true) {
      void vscode.window.showInformationMessage(
        'Sqowe Wingman: Remote Control is on again, so nothing was forgotten.',
      );
      return;
    }
    try {
      const count = await this.forgetRemoteData();
      void vscode.window.showInformationMessage(
        count === 1
          ? 'Sqowe Wingman: the paired phone and the relay token were forgotten.'
          : `Sqowe Wingman: ${count} paired phones and the relay token were forgotten.`,
      );
    } catch (err) {
      this._options.log?.(`[remote] the paired phones could not be forgotten: ${String(err)}`);
      void vscode.window.showErrorMessage(
        'Sqowe Wingman: the paired phones could not be forgotten. The details are in the output channel.',
      );
    }
  }

  /**
   * Whether anything of Remote Control is stored: a paired phone, the relay
   * token, or anything of push. A list that cannot be read may hold phones,
   * so it counts.
   */
  private async _hasRemoteData(): Promise<boolean> {
    try {
      if (await this._options.secrets.get(REMOTE_TOKEN_SECRET_KEY)) return true;
      if ((await this._devices.list()).length > 0) return true;
      // Push alone is something to forget too: the key pair, or a
      // subscription a revocation could not delete.
      return await this._push.hasAnything();
    } catch {
      return true;
    }
  }

  /**
   * Forget everything Remote Control keeps in the secret storage: every
   * paired phone's key, the device list, and the relay token.
   *
   * Offered when the master switch goes off — Remote Control is not running
   * then, so nothing is announced: the relay drops every phone anyway once
   * no window of the machine is connected, and the next start announces the
   * empty list. The push subscriptions and the machine's push key pair go
   * as well (§9).
   *
   * Returns how many phones were forgotten. Every part is tried, whatever
   * happened to the one before it; a failure is reported once all of them
   * have been.
   */
  public async forgetRemoteData(): Promise<number> {
    const failures: unknown[] = [];
    // The ids first: the subscriptions are named by them, and the list is
    // gone once the devices are cleared. A list that cannot be read is a
    // failure, not an empty list — push's own index still finds the
    // subscriptions, but the user is told that Forget did not finish.
    let ids: string[] = [];
    try {
      ids = (await this._devices.list()).map((d) => d.id);
    } catch (err) {
      failures.push(err);
    }
    let count = 0;
    try {
      count = await this._devices.clear();
    } catch (err) {
      failures.push(err);
    }
    try {
      await this._push.clear(ids);
    } catch (err) {
      failures.push(err);
    }
    try {
      await this._options.secrets.delete(REMOTE_TOKEN_SECRET_KEY);
    } catch (err) {
      failures.push(err);
    }
    if (failures.length > 0) throw failures[0];
    this._options.log?.(
      `[remote] forgot ${count} paired phone(s), their notifications and the relay token`,
    );
    return count;
  }

  /** The stored relay token, or an empty string. */
  public async getToken(): Promise<string> {
    return (await this._options.secrets.get(REMOTE_TOKEN_SECRET_KEY)) ?? '';
  }

  /**
   * Tell the relay which devices are paired — and say whether it has been.
   *
   * The list is announced when it **changes** and not when it is read: a
   * revocation changes the list once, and the change is noticed twice — by
   * the store's own notification and by the secret storage's — and a pairing
   * asks for the announcement it needs after the store has already made it.
   * One path, and a list that was sent is not sent again.
   *
   * Only a list that **left** is recorded: one that could not be sent — the
   * connection is down — is sent by the next call, or by the next
   * connection when it opens.
   *
   * A phone that has left the list is told so **before** the new list goes
   * out: the relay closes its connection the moment the list arrives, and
   * delivers what was sent before it first (§5.3).
   *
   * The announcements are **one after another**. Two of them at the same
   * moment would race: the second would find the list already changed, and
   * the bookkeeping would describe a list the relay never had.
   */
  private _announceDevices(expected?: RemoteSession): Promise<boolean> {
    const run = this._announcements.then(
      () => this._announceNow(expected),
      () => this._announceNow(expected),
    );
    this._announcements = run.catch(() => false);
    return run.catch(() => false);
  }

  /** The announcement itself, once it has the lock. */
  private async _announceNow(expected?: RemoteSession): Promise<boolean> {
    // The session this announcement is for: a start that was replaced while
    // it waited must not announce anything to the session that replaced it.
    if (expected !== undefined && this._session !== expected) return false;
    // The session and the hub are **taken now**: an announcement belongs to
    // the session it was started for, and a session that is replaced while
    // the announcement is under way must not be given the old list.
    const session = this._session;
    const hub = this._hub;
    if (!session) return false;
    // A list that is **not known** is not an empty list: the store could
    // not be read, and its cached ids are none. Announcing them would tell
    // every connected phone it was revoked and drop it at the relay — the
    // relay keeps the list it has instead, and the failure that made the
    // list unknown stops Remote Control (§6.1).
    if (this._devices.unavailable) {
      this._options.log?.('[remote] the device list is not known — it is not announced');
      return false;
    }
    const ids = [...this._devices.cachedIds()];
    const joined = ids.join(',');
    if (joined === this._announcedIds) return true;
    const set = new Set(ids);
    const revoked = [...this._announced].filter((device) => !set.has(device));
    if (revoked.length > 0) {
      // The phones that left the list are told at once, together: each
      // notice waits a little for its phone, and the relay — which is what
      // actually closes them — must not wait for one phone after another.
      //
      // The notices are best effort: the relay's list is what actually
      // closes a revoked phone, and a notice that failed must not keep the
      // relay from being told — every phone is waited for, and a failure is
      // only logged.
      const notices = await Promise.allSettled(
        revoked.map(async (device) => hub?.revoke(device)),
      );
      notices.forEach((notice, i) => {
        if (notice.status === 'rejected') {
          this._options.log?.(
            `[remote] the phone ${revoked[i]} could not be told it was revoked: ${String(notice.reason)}`,
          );
        }
      });
      // The world may have moved on while the phones were told: the
      // announcement belongs to the session that is current, and to a list
      // that is still known.
      if (this._session !== session) return false;
      if (this._devices.unavailable) return false;
    }
    if (this._session !== session) return false;
    // The **exact** list is announced: the relay is told what this window
    // decided, not what the store holds a moment later.
    const sent = session.announceDevices([...set]);
    return sent;
  }

  /**
   * The name of the room — the workspace folder's name.
   *
   * The phone shows it instead of an id (§5.4), so that a phone with
   * several windows open can tell them apart.
   */
  private _roomName(): string | undefined {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) return undefined;
    const active = this._options.activeFolder?.();
    if (active !== undefined) {
      const folder = folders.find((f) => f.uri.fsPath === active);
      if (folder) return folder.name;
    }
    return folders[0].name;
  }

  /** The session's push notifications end with it. */
  private _endPush(): void {
    this._pushMoments?.dispose();
    this._pushMoments = undefined;
    this._notifier?.dispose();
    this._notifier = undefined;
  }

  /** Write a line into the output channel — for the failures the user cannot see. */
  public logFailure(line: string): void {
    this._options.log?.(`[remote] ${line}`);
  }

  public dispose(): void {
    this._secretsSubscription.dispose();
    this._devicesSubscription.dispose();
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
