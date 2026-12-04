/**
 * A computer made by hand — for the tests of the phone's code that cannot
 * run the real host: the loader's, in the webview's test runner.
 *
 * It plays the relay and every window at once: the phone's socket is handed
 * to it, it lists its rooms, answers each opening with a real handshake,
 * opens what the phone seals, and greets the phone the way the host does —
 * with the UI in a real bundle when the phone does not have it.
 *
 * The real host is tested against the phone's code in
 * `src/remote/phone-*.test.ts`; this is for the layer above.
 *
 * Not part of the extension or the loader: only tests import it.
 */

import {
  DIRECTION_DEVICE_TO_HOST,
  DIRECTION_HOST_TO_DEVICE,
  base64Decode,
  base64Encode,
  derivePairKey,
  frameAad,
  fromUtf8,
  openFrame,
  pairAad,
  randomBytes,
  sealFrame,
  utf8,
  type RemoteCrypto,
  type RemoteCryptoKey,
} from './remote-crypto';
import {
  buildHandshakeChallenge,
  createHandshakeNonce,
  decodeNonce,
  deriveHandshakeSessionKey,
  isOpenHandshakeFrame,
} from './remote-handshake';
import {
  parseRemoteHandshakeMessage,
  parseRemotePairHandshakeMessage,
  parseRemotePairMessage,
  type RemotePairMessage,
} from './remote-messages';
import {
  PAIR_DIRECTION_HOST,
  PAIR_DIRECTION_PAGE,
  buildPairChallenge,
  pairIdFromSecret,
} from './remote-pairing';
import { messageToPlaintexts } from './remote-parts';
import { RELAY_PAIR_PATH, decodeRelayEnvelope, encodeRelayEnvelope } from './remote-envelope';
import type { PhoneSocketFactory, PhoneSocketHandlers } from './remote-phone-link';

/** The UI a fake computer sends, as the host's provider makes it. */
export interface FakeUi {
  hash: string;
  bytes: number;
  /** The container, gzip-compressed, base64. */
  data: string;
}

/** One window of the fake computer. */
class FakeRoom {
  public key: RemoteCryptoKey | undefined;
  public sendCounter = 0;
  public receiveCounter = 0;
  /** What the phone sent this room, opened. */
  public received: Array<Record<string, unknown>> = [];

  constructor(
    public readonly room: string,
    public readonly name: string,
    public ui: FakeUi,
  ) {}
}

/** A pairing the fake computer offers: VS Code's side of §5.2. */
interface FakePairing {
  secret: Uint8Array;
  approve: boolean;
  handlers?: PhoneSocketHandlers;
  chain: Promise<void>;
  key?: RemoteCryptoKey;
  pairId?: string;
  sendCounter: number;
  receiveCounter: number;
}

export class FakeComputer {
  private readonly _rooms = new Map<string, FakeRoom>();
  private _handlers: PhoneSocketHandlers | undefined;
  private _chain: Promise<void> = Promise.resolve();
  private _pairing: FakePairing | undefined;
  /** How many connections the phone opened, pairing included. */
  public connections = 0;
  /** The machine this computer is. */
  public readonly machine = 'machine-1';
  /** The devices that confirmed their key. */
  public readonly confirmations: string[] = [];

  constructor(
    private readonly _crypto: RemoteCrypto,
    private _deviceId: string,
    private _deviceKey: Uint8Array,
  ) {}

  /** The device the computer knows — the one a pairing made, once it has. */
  public get deviceId(): string {
    return this._deviceId;
  }

  /** Offer a pairing code: the phone that brings the secret is answered. */
  public offerPairing(secret: Uint8Array, options: { approve?: boolean } = {}): void {
    this._pairing = {
      secret,
      approve: options.approve ?? true,
      chain: Promise.resolve(),
      sendCounter: 0,
      receiveCounter: 0,
    };
  }

  /** The phone's socket factory: every connection reaches this computer. */
  public readonly connect: PhoneSocketFactory = (url, handlers) => {
    this.connections += 1;
    if (url.includes(RELAY_PAIR_PATH)) return this._connectPairing(handlers);
    this._handlers = handlers;
    this._chain = Promise.resolve();
    setTimeout(() => {
      handlers.onOpen();
      this._announce();
    }, 0);
    return {
      send: (text) => {
        this._chain = this._chain.then(() => this._fromPhone(text)).catch(() => undefined);
        return true;
      },
      close: () => undefined,
    };
  };

  /** Open a window. */
  public open(room: string, name: string, ui: FakeUi): void {
    this._rooms.set(room, new FakeRoom(room, name, ui));
    this._announce();
  }

  /** Close a window — it goes offline, as a window that reloads does. */
  public close(room: string): void {
    this._rooms.delete(room);
    this._announce();
  }

  /** What the phone sent a room. */
  public received(room: string): Array<Record<string, unknown>> {
    return this._rooms.get(room)?.received ?? [];
  }

  /** Close the phone's connection with a code, the way the relay does. */
  public refuse(code: number): void {
    this._handlers?.onClose(code, '');
  }

  /** Send a room's message to the phone. */
  public async send(room: string, message: unknown): Promise<void> {
    const state = this._rooms.get(room);
    if (!state?.key) throw new Error(`no session with ${room}`);
    const plaintexts = messageToPlaintexts(message as never, `h${state.sendCounter}`);
    for (const plaintext of plaintexts) {
      const counter = state.sendCounter;
      state.sendCounter += 1;
      const sealed = await sealFrame(
        this._crypto,
        state.key,
        counter,
        DIRECTION_HOST_TO_DEVICE,
        frameAad(room, this._deviceId),
        plaintext,
      );
      this._deliver(room, sealed);
    }
  }

  private _connectPairing(handlers: PhoneSocketHandlers): ReturnType<PhoneSocketFactory> {
    const pairing = this._pairing;
    if (!pairing) {
      setTimeout(() => handlers.onClose(4404, 'unknown pairing'), 0);
      return { send: () => false, close: () => undefined };
    }
    pairing.handlers = handlers;
    pairing.chain = Promise.resolve();
    setTimeout(() => handlers.onOpen(), 0);
    return {
      send: (text) => {
        pairing.chain = pairing.chain.then(() => this._fromPairingPage(pairing, text)).catch(() => undefined);
        return true;
      },
      close: () => undefined,
    };
  }

  /** VS Code's side of the pairing channel. */
  private async _fromPairingPage(pairing: FakePairing, text: string): Promise<void> {
    const parsed = decodeRelayEnvelope(text);
    if (!parsed.ok || parsed.envelope.op !== 'pairFrame') return;
    const pairId = parsed.envelope.pairId;
    if (pairId !== (await pairIdFromSecret(this._crypto, pairing.secret))) return;
    const bytes = base64Decode(parsed.envelope.ct);
    const reply = (ct: Uint8Array): void =>
      pairing.handlers?.onMessage(encodeRelayEnvelope({ op: 'pairFrame', pairId, ct: base64Encode(ct) }));
    if (isOpenHandshakeFrame(bytes)) {
      const init = parsePairHandshake(bytes);
      if (!init) return;
      const challenge = buildPairChallenge(this._crypto);
      pairing.key = await derivePairKey(this._crypto, pairing.secret, init, challenge.nonce);
      pairing.pairId = pairId;
      pairing.sendCounter = 0;
      pairing.receiveCounter = 0;
      reply(utf8(JSON.stringify(challenge.message)));
      return;
    }
    if (!pairing.key) return;
    const opened = await openFrame(
      this._crypto,
      pairing.key,
      pairing.receiveCounter++,
      PAIR_DIRECTION_PAGE,
      pairAad(pairId),
      bytes,
    );
    const message = parseRemotePairMessage(JSON.parse(fromUtf8(opened)));
    if (!message.ok) return;
    const seal = async (answer: RemotePairMessage): Promise<void> => {
      reply(
        await sealFrame(
          this._crypto,
          pairing.key!,
          pairing.sendCounter++,
          PAIR_DIRECTION_HOST,
          pairAad(pairId),
          utf8(JSON.stringify(answer)),
        ),
      );
    };
    if (message.message.t === 'pairRequest') {
      if (!pairing.approve) {
        await seal({ t: 'pairRejected', reason: 'refused' });
        return;
      }
      // The pairing makes the device: from now on the phone connects with it.
      this._deviceId = 'device-paired';
      this._deviceKey = randomBytes(this._crypto, 32);
      await seal({
        t: 'pairAccepted',
        machine: this.machine,
        deviceId: this._deviceId,
        deviceKey: base64Encode(this._deviceKey),
      });
      return;
    }
    if (message.message.t === 'pairConfirmed') {
      this.confirmations.push(message.message.deviceId);
      pairing.handlers?.onClose(1000, 'paired');
    }
  }

  private _announce(): void {
    this._handlers?.onMessage(encodeRelayEnvelope({ op: 'rooms', rooms: [...this._rooms.keys()] }));
  }

  private _deliver(room: string, bytes: Uint8Array): void {
    this._handlers?.onMessage(encodeRelayEnvelope({ op: 'frame', room, ct: base64Encode(bytes) }));
  }

  private async _fromPhone(text: string): Promise<void> {
    const parsed = decodeRelayEnvelope(text);
    if (!parsed.ok || parsed.envelope.op !== 'frame') return;
    const state = this._rooms.get(parsed.envelope.room);
    if (!state) return;
    const bytes = base64Decode(parsed.envelope.ct);
    if (isOpenHandshakeFrame(bytes)) {
      const init = parseRemoteHandshakeMessage(JSON.parse(fromUtf8(bytes)));
      if (!init.ok || !('nD' in init.message)) return;
      const deviceNonce = decodeNonce(init.message.nD);
      if (!deviceNonce) return;
      const hostNonce = createHandshakeNonce(this._crypto);
      state.key = await deriveHandshakeSessionKey(
        this._crypto,
        this._deviceKey,
        deviceNonce,
        hostNonce,
        state.room,
      );
      state.sendCounter = 0;
      state.receiveCounter = 0;
      const challenge = await buildHandshakeChallenge(
        this._crypto,
        state.room,
        this._deviceId,
        state.key,
        hostNonce,
      );
      this._deliver(state.room, utf8(JSON.stringify(challenge)));
      return;
    }
    if (!state.key) return;
    const counter = state.receiveCounter;
    state.receiveCounter += 1;
    const plaintext = await openFrame(
      this._crypto,
      state.key,
      counter,
      DIRECTION_DEVICE_TO_HOST,
      frameAad(state.room, this._deviceId),
      bytes,
    );
    const message = JSON.parse(fromUtf8(plaintext)) as Record<string, unknown>;
    state.received.push(message);
    if (message['t'] === 'hello') {
      await this.send(state.room, {
        t: 'helloReply',
        protocolVersion: 1,
        room: state.room,
        roomName: state.name,
        uiVersion: '0.4.7',
        uiHash: state.ui.hash,
        uiBytes: state.ui.bytes,
      });
      if (message['cachedUi'] !== state.ui.hash) {
        await this.send(state.room, { t: 'bundle', uiHash: state.ui.hash, data: state.ui.data });
      }
    }
  }
}

/** The page's opening on a pairing channel: its nonce. */
function parsePairHandshake(bytes: Uint8Array): Uint8Array | undefined {
  const parsed = parseRemotePairHandshakeMessage(JSON.parse(fromUtf8(bytes)));
  if (!parsed.ok || !('nP' in parsed.message)) return undefined;
  return decodeNonce(parsed.message.nP) ?? undefined;
}
