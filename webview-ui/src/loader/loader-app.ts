/**
 * The loader — what the relay serves, and what runs before the UI does.
 *
 * The loader is small and changes rarely: it is copied into each user's
 * relay, and a relay is updated whenever its owner gets to it. So it does
 * only what has to happen before the extension's UI can run, and then hands
 * over (design doc §8.1):
 *
 * 1. **Pairing.** A phone without a key is paired here — from the link in the
 *    QR code, scanned or pasted — and keeps its key in IndexedDB.
 * 2. **The connection.** One connection to the relay, one encrypted session
 *    per window of the computer (`remote-device-client.ts`).
 * 3. **The UI.** The windows' greetings bring the UI of the installed
 *    extension; the loader checks it, keeps it, and runs it from `blob:`
 *    URLs — with the interface of `loader-api.ts` published first, so that
 *    the UI can reach the rooms.
 *
 * Which room is opened: the one the address names (`#room=<id>`, which is
 * also where a notification will lead), else the one opened last, else the
 * only one; with several and none of those, no room — the UI shows the
 * list. Another room is opened by starting the page again with that room:
 * the page is then the room's from the start, its UI included.
 *
 * Everything that touches the browser is handed in ({@link LoaderDeps}),
 * so that the tests run the loader without one.
 */

import { importDeviceKey, type RemoteCrypto, type RemoteCryptoKey } from '@shared/remote-crypto';
import { parsePairingFragment } from '@shared/remote-pairing';
import {
  PairClient,
  type PairClientState,
  type PairOutcome,
} from '@shared/remote-pair-client';
import {
  DeviceClient,
  type DeviceClientState,
  type RoomInfo,
} from '@shared/remote-device-client';
import {
  readUiContainer,
  uiBytesMatch,
  unpackUiBundle,
  type RemoteGunzip,
  type RemoteUiFiles,
} from '@shared/remote-ui-container';
import type { PhoneSocketFactory } from '@shared/remote-phone-link';
import {
  LOADER_API_VERSION,
  type Unsubscribe,
  type WingmanLoaderApi,
} from '../remote/loader-api';
import type { LoaderStore, StoredPairing } from './storage';
import { LOADER_VERSION } from './version';
import type { LoaderView, Screen } from './view';

/**
 * The most host messages kept for a room before the UI listens.
 *
 * The UI listens a moment after it starts; this only bounds a page whose UI
 * never does.
 */
export const MAX_EARLY_MESSAGES = 10_000;

/** Where the page is, and how it moves. */
export interface LoaderLocation {
  /** The fragment, with its `#`. */
  hash(): string;
  /** Take the fragment out of the address — the pairing secret must not stay there. */
  clearHash(): void;
  /** Start the page again on a room, or on the list. */
  restart(target: { room: string } | { list: true } | undefined): void;
}

/** What the loader is given. */
export interface LoaderDeps {
  crypto: RemoteCrypto;
  store: LoaderStore;
  connect: PhoneSocketFactory;
  /** The relay's WebSocket address — the page's own server. */
  relayBase: string;
  /** The page's own origin: a pairing link must be for this relay. */
  pageOrigin: string;
  view: LoaderView;
  location: LoaderLocation;
  gunzip: RemoteGunzip;
  /** Run the UI: publish nothing, only add its files to the page. */
  runUi: (files: RemoteUiFiles) => Promise<void>;
  /** Publish the interface for the UI, before it runs. */
  publish: (api: WingmanLoaderApi) => void;
  /** Ask the browser to keep the page's storage. */
  persist: () => Promise<void>;
  /** The phone's name, as the browser suggests it. */
  deviceName: () => string;
  /** An iPhone outside its Home Screen app: its storage is not the app's. */
  inIosTab: () => boolean;
  /** The room opened last — remembered for the next start. */
  lastRoom: { get(): string | undefined; set(room: string): void };
  visible: () => boolean;
  now: () => number;
  log: (line: string) => void;
}

/** The loader's state. */
type Phase =
  | { kind: 'idle' }
  | { kind: 'pairing'; client?: PairClient }
  | { kind: 'connected'; client: DeviceClient }
  | { kind: 'running'; client: DeviceClient; uiHash: string }
  | { kind: 'stopped' };

export class LoaderApp {
  private readonly _deps: LoaderDeps;
  private _phase: Phase = { kind: 'idle' };
  /** The room to open, once its UI is ready. Undefined: the list. */
  private _target: string | undefined;
  /** The address asked for the list: no room is opened on its own. */
  private _listAsked = false;
  /** Whether a UI is being started — one at a time. */
  private _starting = false;
  /** The rooms changed while a UI was being started. */
  private _roomsChangedWhileStarting = false;
  /** The latest rooms the connection reported. */
  private _rooms: readonly RoomInfo[] = [];
  private readonly _early = new Map<string, Record<string, unknown>[]>();
  private readonly _hostListeners = new Set<
    (room: string, messages: readonly Record<string, unknown>[]) => void
  >();
  private readonly _otherListeners = new Set<
    (room: string, message: Record<string, unknown>) => void
  >();
  private readonly _roomListeners = new Set<(rooms: readonly RoomInfo[]) => void>();
  private readonly _stateListeners = new Set<(state: DeviceClientState) => void>();

  constructor(deps: LoaderDeps) {
    this._deps = deps;
  }

  /** Start: read the address, then pair or connect. */
  public async start(): Promise<void> {
    const hash = this._deps.location.hash();
    const pairing = parsePairingLink(hash, this._deps.pageOrigin);
    if (pairing.kind !== 'none') {
      // The secret is in the address: it is taken out at once, before
      // anything else can see it or the page can be saved with it.
      this._deps.location.clearHash();
    }
    const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
    const room = params.get('room');
    if (room) this._target = room;
    if (params.has('rooms')) this._listAsked = true;

    if (pairing.kind === 'link') {
      await this._askName(pairing.machine, pairing.secret);
      return;
    }
    let stored;
    try {
      stored = await this._deps.store.pairing();
    } catch (err) {
      this._deps.log(`the pairing could not be read: ${String(err)}`);
      this._show({
        kind: 'status',
        tone: 'error',
        title: 'This browser will not keep the pairing',
        detail:
          'Wingman keeps its key in the browser\'s storage, and the storage cannot be used. ' +
          'A private window does that — open the page in a normal one.',
      });
      return;
    }
    if (!stored) {
      this._welcome();
      return;
    }
    this._connect(stored.machine, stored.deviceId, stored.key);
  }

  /** Stop: give a pairing up, close the connection. */
  public stop(): void {
    const phase = this._phase;
    this._phase = { kind: 'stopped' };
    if (phase.kind === 'pairing') phase.client?.cancel();
    if (phase.kind === 'connected' || phase.kind === 'running') phase.client.stop();
  }

  // ─── Pairing ──────────────────────────────────────────────────────────────

  private _welcome(error?: string): void {
    this._phase = { kind: 'idle' };
    this._show({
      kind: 'welcome',
      iosTab: this._deps.inIosTab(),
      ...(error ? { error } : {}),
      onLink: (text) => {
        const link = parsePairingLink(text.trim(), this._deps.pageOrigin);
        if (link.kind === 'link') {
          void this._askName(link.machine, link.secret);
          return;
        }
        this._welcome(
          link.kind === 'elsewhere'
            ? 'This code belongs to another relay. Open its link on the phone instead.'
            : 'That is not a pairing link. Make a new code in VS Code: Wingman: Pair a Phone.',
        );
      },
    });
  }

  private async _askName(machine: string, secret: Uint8Array): Promise<void> {
    let replacing = false;
    try {
      replacing = (await this._deps.store.pairing()) !== undefined;
    } catch {
      // Reading failed; pairing will say so when it tries to keep the key.
    }
    this._phase = { kind: 'idle' };
    this._show({
      kind: 'name',
      name: this._deps.deviceName(),
      replacing,
      iosTab: this._deps.inIosTab(),
      onPair: (name) => void this._pair(machine, secret, name),
      onCancel: () => void this.start(),
    });
  }

  private async _pair(machine: string, secret: Uint8Array, name: string): Promise<void> {
    const deps = this._deps;
    const client = new PairClient({
      crypto: deps.crypto,
      connect: deps.connect,
      relayBase: deps.relayBase,
      machine,
      secret,
      name,
      keep: async (accepted) => {
        const key = await importDeviceKey(deps.crypto, accepted.deviceKey);
        // The bytes are not kept: from here on the key is an object the
        // page cannot read back.
        accepted.deviceKey.fill(0);
        await deps.store.setPairing({
          machine: accepted.machine,
          deviceId: accepted.deviceId,
          key,
          pairedAt: deps.now(),
        });
      },
      discard: async ({ deviceId }) => {
        const stored = await deps.store.pairing();
        if (stored?.deviceId === deviceId) await deps.store.clearPairing();
      },
      onState: (state) => this._showPairState(state, client),
      log: deps.log,
    });
    this._phase = { kind: 'pairing', client };
    const outcome = await client.run();
    if (this._phase.kind !== 'pairing' || this._phase.client !== client) return;
    await this._afterPairing(client, outcome);
  }

  private _showPairState(state: PairClientState, client: PairClient): void {
    if (this._phase.kind !== 'pairing' || this._phase.client !== client) return;
    this._show({
      kind: 'waiting',
      step: state,
      onCancel: () => client.cancel(),
    });
  }

  private async _afterPairing(client: PairClient, outcome: PairOutcome): Promise<void> {
    // Every wait below can outlast the pairing — the page may have been
    // stopped or sent elsewhere meanwhile: it goes on only while this
    // pairing is still the page's.
    const current = (): boolean => this._phase.kind === 'pairing' && this._phase.client === client;
    if (outcome.kind === 'paired') {
      try {
        await this._deps.persist();
      } catch (err) {
        this._deps.log(`the browser would not promise to keep the storage: ${String(err)}`);
      }
      if (!current()) return;
      let stored: StoredPairing | undefined;
      try {
        stored = await this._deps.store.pairing();
      } catch (err) {
        this._deps.log(`the pairing could not be read back: ${String(err)}`);
      }
      if (!current()) return;
      if (!stored) {
        this._welcome(
          'The browser did not keep the key. Use a normal (not private) window, make a new ' +
            'code in VS Code and try again.',
        );
        return;
      }
      this._connect(stored.machine, stored.deviceId, stored.key);
      return;
    }
    if (outcome.kind === 'cancelled') {
      this._welcome();
      return;
    }
    this._welcome(pairingProblem(outcome));
  }


  // ─── The connection ───────────────────────────────────────────────────────

  private _connect(machine: string, deviceId: string, key: RemoteCryptoKey): void {
    const deps = this._deps;
    const client = new DeviceClient({
      crypto: deps.crypto,
      connect: deps.connect,
      relayBase: deps.relayBase,
      machine,
      deviceId,
      deviceKey: key,
      loaderVersion: LOADER_VERSION,
      cachedUi: async () => (await deps.store.latestUi())?.hash,
      keepBundle: async (bundle, expected) => {
        const result = await unpackUiBundle(deps.crypto, bundle, expected, deps.gunzip);
        if (!result.ok) {
          deps.log(`the UI was not kept: ${result.reason}`);
          return false;
        }
        await deps.store.putUi({ hash: expected.uiHash, bytes: result.bytes, usedAt: deps.now() });
        return true;
      },
      visible: deps.visible(),
      log: deps.log,
      events: {
        onState: (state) => this._onState(client, state),
        onRooms: (rooms) => this._onRooms(client, rooms),
        onHostMessages: (room, messages) => this._onHostMessages(room, messages),
        onOther: (room, message) => {
          for (const listener of this._otherListeners) listener(room, message);
        },
      },
    });
    this._rooms = [];
    this._phase = { kind: 'connected', client };
    this._show({ kind: 'status', tone: 'progress', title: 'Connecting to your computer…' });
    client.start();
  }

  /** The page went on or off screen, or the network came back. */
  public onVisible(visible: boolean): void {
    const client = this._client();
    if (!client) return;
    client.setVisible(visible);
    if (visible) client.reconnectNow();
  }

  public onOnline(): void {
    this._client()?.reconnectNow();
  }

  private _client(): DeviceClient | undefined {
    const phase = this._phase;
    return phase.kind === 'connected' || phase.kind === 'running' ? phase.client : undefined;
  }

  private _onState(client: DeviceClient, state: DeviceClientState): void {
    if (this._client() !== client) return;
    for (const listener of this._stateListeners) listener(state);
    if (state.kind === 'unpaired') {
      void this._unpaired(state.reason);
      return;
    }
    if (this._phase.kind === 'running') return;
    switch (state.kind) {
      case 'connecting':
        this._show({ kind: 'status', tone: 'progress', title: 'Connecting to your computer…' });
        return;
      case 'online':
        this._show({ kind: 'status', tone: 'progress', title: 'Looking for VS Code windows…' });
        return;
      case 'offline':
        this._show({
          kind: 'status',
          tone: 'waiting',
          title: 'Your computer is offline',
          detail:
            'No VS Code window has Remote Control running. Start it in VS Code ' +
            '(Wingman: Start Remote Control) — this page connects by itself.',
        });
        return;
      case 'reconnecting':
        this._show({
          kind: 'status',
          tone: 'waiting',
          title: 'Connection lost',
          detail: 'Trying again…',
        });
        return;
      default:
        return;
    }
  }

  private async _unpaired(reason: 'not-paired' | 'revoked'): Promise<void> {
    this._phase = { kind: 'stopped' };
    try {
      await this._deps.store.clearPairing();
    } catch (err) {
      this._deps.log(`the key could not be deleted: ${String(err)}`);
    }
    this._show({
      kind: 'status',
      tone: 'error',
      title: 'This phone is not paired any more',
      detail:
        reason === 'revoked'
          ? 'It was removed in VS Code. Pair it again to continue.'
          : 'Your computer does not know this phone. Pair it again to continue.',
      action: { label: 'Pair again', run: () => this._welcome() },
    });
  }

  private _onRooms(client: DeviceClient, rooms: readonly RoomInfo[]): void {
    if (this._client() !== client) return;
    this._rooms = rooms;
    for (const listener of this._roomListeners) listener(rooms);
    this._reconcile(client);
  }

  /** Act on the latest rooms — now, or once the UI that is starting has started. */
  private _reconcile(client: DeviceClient): void {
    const rooms = this._rooms;
    const phase = this._phase;
    if (phase.kind === 'running') {
      // The open room's window now runs another version of the extension —
      // it was updated and reloaded: the page starts again on it, with its UI.
      const open = rooms.find((room) => room.room === client.openRoomId);
      if (open?.state === 'ready' && open.uiHash && open.uiHash !== phase.uiHash) {
        this._deps.location.restart({ room: open.room });
      }
      return;
    }
    if (phase.kind !== 'connected') return;
    if (this._starting) {
      // A UI is being started: what changed is looked at when it has — the
      // change may be the very room it starts from.
      this._roomsChangedWhileStarting = true;
      return;
    }
    void this._choose(client, rooms);
  }


  /** Choose the room to open, and start the UI once it is ready. */
  private async _choose(client: DeviceClient, rooms: readonly RoomInfo[]): Promise<void> {
    if (rooms.length === 0) {
      this._show({
        kind: 'status',
        tone: 'waiting',
        title: 'No VS Code window is connected',
        detail: 'Start Remote Control in a VS Code window — it appears here by itself.',
      });
      return;
    }
    const target = this._pickRoom(rooms);
    if (target) {
      if (target.state === 'connecting') {
        this._show({ kind: 'status', tone: 'progress', title: `Opening ${target.name ?? 'the window'}…` });
        return;
      }
      if (target.state === 'failed') {
        const others = rooms.some((room) => room.room !== target.room && room.state === 'ready');
        this._show({
          kind: 'status',
          tone: 'error',
          title: target.problem?.message ?? 'This window cannot be opened.',
          ...(target.problem?.code === 'update-relay'
            ? { detail: 'The page your relay serves is older than this version of Wingman.' }
            : {}),
          ...(others
            ? { action: { label: 'Show the other windows', run: () => this._deps.location.restart({ list: true }) } }
            : {}),
        });
        return;
      }
      await this._startUi(client, target, target.room);
      return;
    }
    const ready = rooms.find((room) => room.state === 'ready' && room.uiHash);
    if (!ready) {
      const failed = rooms.every((room) => room.state === 'failed');
      this._show(
        failed
          ? {
              kind: 'status',
              tone: 'error',
              title: rooms[0]?.problem?.message ?? 'No window can be opened.',
            }
          : { kind: 'status', tone: 'progress', title: 'Opening your windows…' },
      );
      return;
    }
    await this._startUi(client, ready, undefined);
  }

  /** The room the page is to open, if it is listed. */
  private _pickRoom(rooms: readonly RoomInfo[]): RoomInfo | undefined {
    if (this._listAsked) return undefined;
    const byId = (id: string | undefined): RoomInfo | undefined =>
      id === undefined ? undefined : rooms.find((room) => room.room === id);
    return (
      byId(this._target) ??
      byId(this._deps.lastRoom.get()) ??
      (rooms.length === 1 ? rooms[0] : undefined)
    );
  }

  /** Check the kept UI of a room, publish the interface, and run the UI. */
  private async _startUi(client: DeviceClient, source: RoomInfo, open: string | undefined): Promise<void> {
    const hash = source.uiHash;
    if (!hash) return;
    this._starting = true;
    this._roomsChangedWhileStarting = false;
    try {
      const files = await this._keptUi(hash);
      if (this._client() !== client || this._phase.kind !== 'connected') return;
      // The rooms may have changed while the kept UI was read: the room this
      // UI came from must still offer it — a window that reloaded with an
      // updated extension, failed or closed meanwhile is not run from. The
      // latest rooms are looked at again when the start ends.
      const now = this._rooms.find((room) => room.room === source.room);
      if (now?.state !== 'ready' || now.uiHash !== hash) {
        this._roomsChangedWhileStarting = true;
        return;
      }
      if (!files) {
        this._show({
          kind: 'status',
          tone: 'error',
          title: 'The page Wingman sent could not be read',
          detail: 'Reload the page to fetch it again.',
          action: { label: 'Reload', run: () => this._deps.location.restart(undefined) },
        });
        return;
      }
      // The room is opened before the UI runs: its catch-up is on its way
      // while the UI starts, and waits for it here (onHostMessages).
      if (open !== undefined) {
        client.openRoom(open);
        this._deps.lastRoom.set(open);
      }
      this._phase = { kind: 'running', client, uiHash: hash };
      this._deps.publish(this._api(client, hash));
      this._show({ kind: 'hidden' });
      try {
        await this._deps.runUi(files);
      } catch (err) {
        this._deps.log(`the UI did not start: ${String(err)}`);
        this._show({
          kind: 'status',
          tone: 'error',
          title: 'The page Wingman sent did not start',
          action: { label: 'Reload', run: () => this._deps.location.restart(undefined) },
        });
      }
    } finally {
      this._starting = false;
      // What changed while the UI was started is acted on now: nothing
      // promises that another change will come and do it.
      if (this._roomsChangedWhileStarting && this._client() === client) {
        this._roomsChangedWhileStarting = false;
        this._reconcile(client);
      }
    }
  }


  /**
   * The kept UI, checked again: a cache is checked before every run (§8.1,
   * step 4). A UI that no longer matches its hash is not run.
   */
  private async _keptUi(hash: string): Promise<RemoteUiFiles | undefined> {
    const deps = this._deps;
    let kept;
    try {
      kept = await deps.store.ui(hash);
    } catch (err) {
      deps.log(`the kept UI could not be read: ${String(err)}`);
      return undefined;
    }
    if (!kept || !(await uiBytesMatch(deps.crypto, kept.bytes, hash))) {
      if (kept) {
        deps.log('the kept UI does not match its hash — it is dropped');
        await deps.store.deleteUi(hash).catch(() => undefined);
      }
      return undefined;
    }
    const files = readUiContainer(kept.bytes);
    if (files) await deps.store.putUi({ ...kept, usedAt: deps.now() }).catch(() => undefined);
    return files ?? undefined;
  }

  // ─── The UI's side ────────────────────────────────────────────────────────

  private _onHostMessages(room: string, messages: readonly Record<string, unknown>[]): void {
    if (this._hostListeners.size > 0) {
      for (const listener of this._hostListeners) listener(room, messages);
      return;
    }
    // The UI is not listening yet: the messages wait for it, in order.
    const early = this._early.get(room) ?? [];
    early.push(...messages);
    if (early.length > MAX_EARLY_MESSAGES) early.splice(0, early.length - MAX_EARLY_MESSAGES);
    this._early.set(room, early);
  }

  private _api(client: DeviceClient, uiHash: string): WingmanLoaderApi {
    const deps = this._deps;
    const listen = <T>(set: Set<T>, listener: T): Unsubscribe => {
      set.add(listener);
      return () => set.delete(listener);
    };
    const api: WingmanLoaderApi = {
      apiVersion: LOADER_API_VERSION,
      loaderVersion: LOADER_VERSION,
      uiHash,
      connection: () => client.state,
      onConnection: (listener) => listen(this._stateListeners, listener),
      rooms: () => client.rooms(),
      onRooms: (listener) => listen(this._roomListeners, listener),
      openRoomId: () => client.openRoomId,
      openRoom: (room) => {
        if (room === client.openRoomId) return;
        deps.location.restart(room === undefined ? { list: true } : { room });
      },
      onHostMessages: (listener) => {
        const first = this._hostListeners.size === 0;
        this._hostListeners.add(listener);
        if (first) {
          // What came before the UI listened is handed over, room by room.
          for (const [room, messages] of this._early) listener(room, messages);
          this._early.clear();
        }
        return () => this._hostListeners.delete(listener);
      },
      onOther: (listener) => listen(this._otherListeners, listener),
      sendClient: (room, message) => client.sendClient(room, message),
      sendInner: (room, message) => client.sendInner(room, message),
      forget: async () => {
        client.stop();
        this._phase = { kind: 'stopped' };
        await deps.store.clearPairing();
        deps.location.restart(undefined);
      },
    };
    return Object.freeze(api);
  }

  private _show(screen: Screen): void {
    this._deps.view.show(screen);
  }
}

// ─── The pairing link ────────────────────────────────────────────────────────

/** What a text the user scanned or pasted is. */
export type PairingLinkResult =
  | { kind: 'link'; machine: string; secret: Uint8Array }
  /** A pairing link — for another relay. */
  | { kind: 'elsewhere' }
  | { kind: 'none' };

/**
 * Read a pairing link: a whole link, or the fragment of one.
 *
 * A whole link must be for **this** relay: the code was made for the relay
 * whose address it carries, and this page can only reach its own.
 */
export function parsePairingLink(text: string, pageOrigin: string): PairingLinkResult {
  let fragment = text;
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return { kind: 'none' };
    }
    fragment = url.hash;
    const parsed = parsePairingFragment(fragment);
    if (!parsed) return { kind: 'none' };
    if (url.origin !== new URL(pageOrigin).origin) return { kind: 'elsewhere' };
    return { kind: 'link', ...parsed };
  }
  const parsed = parsePairingFragment(fragment);
  return parsed ? { kind: 'link', ...parsed } : { kind: 'none' };
}

/** What to tell the user about a pairing that did not end paired. */
export function pairingProblem(outcome: Exclude<PairOutcome, { kind: 'paired' }>): string {
  switch (outcome.kind) {
    case 'refused':
      return 'VS Code did not approve this phone.';
    case 'expired':
      return 'The code ran out before it was approved. Make a new one in VS Code.';
    case 'unknown-code':
      return 'This code has expired or was used already. Make a new one in VS Code.';
    case 'offline':
      return 'The VS Code window that showed the code is not connected. Make a new code.';
    case 'unreachable':
      return 'The relay could not be reached. Check the connection and try again.';
    case 'lost':
      return 'The connection dropped during pairing. Make a new code in VS Code.';
    case 'not-kept':
      return 'The browser could not keep the key. A private window cannot — use a normal one.';
    case 'failed':
      return 'Pairing failed. Make a new code in VS Code and try again.';
    case 'cancelled':
      return '';
  }
}
