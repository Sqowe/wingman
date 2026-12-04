/**
 * The outer envelope — the *only* thing the relay ever sees.
 *
 * Remote Control connects a VS Code window (the host) to one or more phones
 * through a relay the user hosts themselves. The relay routes frames between
 * them and stores nothing, so the contract below is deliberately tiny: JSON
 * text frames over a WebSocket, carrying ids, a ciphertext and nothing else.
 *
 * The relay is assumed to be able to observe and drop traffic. It therefore
 * never sees a Wingman message, a folder name, a command or a question — only
 * the machine id, a room id, a device id, a ciphertext, and the timing and
 * size of the traffic. See `docs/design/remote-control.md` §5.1 and §10.
 *
 * ## Direction
 *
 * One `frame` op serves both directions, and the `device` field says which:
 *
 * - **host → relay** frames carry `device` — the relay needs it to pick the
 *   right phone.
 * - **device → relay** frames omit it — the relay knows which device the
 *   connection is, and tags the frame with that id when it forwards to the
 *   host.
 *
 * ## Versioning
 *
 * The envelope version lives in the path (`/ws/v1/…`) and is only ever
 * changed in a backward-compatible way. Self-hosted relays lag behind the
 * Marketplace extension, so a version bump must never break an older relay:
 * new fields are added, existing ones keep their meaning. The host declares
 * the minimum envelope version it needs and says so plainly when a relay is
 * older, rather than failing obscurely.
 *
 * ## A note on keeping this in step with the relay
 *
 * This file is a **copy** of the relay's own `src/core/envelope.ts`, in the
 * separate `wingman-relay` repository. The two repositories cannot import
 * each other — the extension is published to the Marketplace, the relay is
 * cloned from source by whoever deploys it — so the contract is maintained
 * by hand on both sides.
 *
 * When the envelope changes, change it in both places in the same commit,
 * and keep it backward compatible.
 *
 * ## Both ends validate
 *
 * The relay is not trusted by the host, and the host is not trusted by the
 * phone. Every envelope is therefore parsed by {@link parseRelayEnvelope},
 * which is strict: an unknown op, a missing field, a wrong type or an
 * oversized ciphertext is rejected rather than repaired.
 */

/** Version of the envelope contract. */
export const RELAY_ENVELOPE_VERSION = 'v1';

/** WebSocket path the host connects to. */
export const RELAY_HOST_PATH = '/ws/v1/host';

/** WebSocket path a device connects to. */
export const RELAY_DEVICE_PATH = '/ws/v1/device';

/** WebSocket path a pairing session connects to. */
export const RELAY_PAIR_PATH = '/ws/v1/pair';

/**
 * Maximum size of one frame, in bytes of ciphertext.
 *
 * The relay enforces it, and the host enforces it before sending, so an
 * oversized frame is refused at the sender rather than dropped in the middle
 * of a connection. 1 MiB is conservative: Cloudflare's Durable Objects now
 * allow considerably more, but the smaller cap keeps a frame comfortably
 * inside a base64 payload and bounds what a misbehaving peer can push through
 * the relay in one message.
 */
export const RELAY_MAX_FRAME_BYTES = 1_048_576;

/**
 * Maximum length of the base64 `ct` field, derived from
 * {@link RELAY_MAX_FRAME_BYTES}.
 *
 * The base64 of exactly 1 MiB is this long; the *decoded* size is what the
 * protocol caps, and {@link isCiphertext} checks that.
 */
export const RELAY_MAX_CT_CHARS = Math.ceil(RELAY_MAX_FRAME_BYTES / 3) * 4;

/**
 * The largest WebSocket message the relay accepts.
 *
 * The protocol's cap is on the *ciphertext* — 1 MiB, which is
 * {@link RELAY_MAX_FRAME_BYTES}. On the wire that ciphertext travels as
 * base64, which is about a third larger, plus the JSON envelope around it.
 *
 * The limit has to be the same on both ends, and it has to be checked
 * *before* the message is decoded and parsed: an oversized frame must not
 * cost a parse.
 */
export const RELAY_MAX_MESSAGE_BYTES = RELAY_MAX_CT_CHARS + 4096;

/** Maximum number of device ids the host may announce for one machine. */
export const RELAY_MAX_DEVICES = 64;

/** Maximum number of rooms the relay may report for one machine. */
export const RELAY_MAX_ROOMS = 64;

/** Maximum number of pairing channels one machine may have open at a time. */
export const RELAY_MAX_PAIRS = 64;

/** Maximum length of a machine, room, device or pair id, in characters. */
export const RELAY_MAX_ID_CHARS = 128;

/**
 * The relay's revision of the `v1` contract.
 *
 * The path says which envelope a relay speaks; the revision says which
 * *additions* to it the relay has. A relay greets every host with a
 * `welcome` that carries it, so the extension can tell an older relay apart
 * and say "update your relay" rather than fail obscurely. A relay that sends
 * no `welcome` predates the greeting: it is revision 0.
 *
 * - **1** — the `welcome` greeting; a window that reconnects takes its room
 *   back from the connection it left behind; a phone that is refused is
 *   told why, with one of the close codes below.
 */
export const RELAY_REVISION = 1;

// ─── Close codes ─────────────────────────────────────────────────────────────
//
// A browser does not show a page the HTTP status of a refused WebSocket
// upgrade: the page sees only an abnormal closure (1006), exactly what a
// dropped network looks like. So the relay refuses a phone — a device or a
// pairing session — by accepting the connection and closing it at once with
// one of these codes, which a browser does show. Nothing else is ever sent on
// such a connection. The same codes close a phone that is already connected
// when the same thing becomes true of it.
//
// The host is refused at the HTTP level: it is not a browser, and its
// WebSocket client reads the status.

/**
 * The machine has no window online, or its window has not announced its
 * devices yet. The phone should try again later.
 */
export const RELAY_CLOSE_MACHINE_OFFLINE = 4503;

/**
 * The machine is online and does not allow this device: it has been unpaired.
 * The phone has to pair again.
 */
export const RELAY_CLOSE_NOT_PAIRED = 4403;

/**
 * The machine is online and has no such pairing channel: the pairing code
 * expired, was used, or the window that showed it went away. The phone needs
 * a new code.
 */
export const RELAY_CLOSE_UNKNOWN_PAIRING = 4404;

// ─── Envelope shapes ─────────────────────────────────────────────────────────

/** The host announces that this window is online as `room` of `machine`. */
export interface RelayOpen {
  op: 'open';
  machine: string;
  room: string;
}

/** The host is going away and the room is closed. */
export interface RelayClose {
  op: 'close';
  room: string;
}

/**
 * The host announces the device ids allowed for this machine.
 *
 * Ids only — never keys. The relay uses the list to drop a connection from a
 * device the host does not recognise, before any ciphertext is exchanged.
 */
export interface RelayDevices {
  op: 'devices';
  machine: string;
  devices: string[];
}

/**
 * A ciphertext for one device.
 *
 * `device` is present on host → relay frames and absent on device → relay
 * frames; see the module header.
 */
export interface RelayFrame {
  op: 'frame';
  room: string;
  device?: string;
  ct: string;
}

/** The host opens a pairing channel. */
export interface RelayPairOpen {
  op: 'pairOpen';
  machine: string;
  pairId: string;
}

/** The host closes a pairing channel. */
export interface RelayPairClose {
  op: 'pairClose';
  pairId: string;
}

/** The relay reports the machine's online rooms to its devices. */
export interface RelayRooms {
  op: 'rooms';
  rooms: string[];
}

/** The relay reports that a device joined a room. */
export interface RelayDeviceJoined {
  op: 'deviceJoined';
  room: string;
  device: string;
}

/** The relay reports that a device left a room. */
export interface RelayDeviceLeft {
  op: 'deviceLeft';
  room: string;
  device: string;
}

/** A ciphertext on a pairing channel. */
export interface RelayPairFrame {
  op: 'pairFrame';
  pairId: string;
  ct: string;
}

/**
 * The relay greets a host as soon as it is connected.
 *
 * `rev` is the relay's {@link RELAY_REVISION}. A relay that sends no
 * `welcome` predates the greeting, which is revision 0.
 */
export interface RelayWelcome {
  op: 'welcome';
  rev: number;
}

/** Every envelope the relay may carry, in either direction. */
export type RelayEnvelope =
  | RelayOpen
  | RelayClose
  | RelayDevices
  | RelayFrame
  | RelayPairOpen
  | RelayPairClose
  | RelayRooms
  | RelayDeviceJoined
  | RelayDeviceLeft
  | RelayPairFrame
  | RelayWelcome;

/** Every op the relay understands. */
export type RelayOp = RelayEnvelope['op'];

/** The ops the host sends. */
export const RELAY_HOST_OPS: readonly RelayOp[] = [
  'open',
  'close',
  'devices',
  'frame',
  'pairOpen',
  'pairClose',
  'pairFrame',
];

/**
 * The ops a device sends.
 *
 * A device's connection carries room traffic only. Pairing has its own
 * connection, on its own path, with its own list below.
 */
export const RELAY_DEVICE_OPS: readonly RelayOp[] = ['frame'];

/** The ops a pairing session — the phone, while it pairs — sends. */
export const RELAY_PAIR_OPS: readonly RelayOp[] = ['pairFrame'];

/**
 * The ops the relay sends to the host.
 *
 * `rooms` is *not* here: the relay reports a machine's online rooms to its
 * **devices** (a device needs to know which windows it can attach to), while
 * the host knows its own rooms already.
 */
export const RELAY_TO_HOST_OPS: readonly RelayOp[] = [
  'welcome',
  'frame',
  'deviceJoined',
  'deviceLeft',
  'pairFrame',
];

/** The ops the relay sends to a device. */
export const RELAY_TO_DEVICE_OPS: readonly RelayOp[] = ['frame', 'rooms'];

/**
 * The ops the relay sends to a pairing session.
 *
 * A pairing session is the phone, while it pairs. The host's answer on the
 * pairing channel — the device id and the device key — travels back to the
 * phone as a `pairFrame`, and this list is where that is said.
 */
export const RELAY_TO_PAIR_OPS: readonly RelayOp[] = ['pairFrame'];

// ─── Parsing ─────────────────────────────────────────────────────────────────

/** The outcome of parsing an envelope. */
export type RelayParseResult =
  | { ok: true; envelope: RelayEnvelope }
  | { ok: false; reason: string };

/** True for a plain object (not an array, not null). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True for a non-empty string within the id length cap. */
function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= RELAY_MAX_ID_CHARS;
}

/**
 * True for a base64 string whose *decoded* size is within the frame cap.
 *
 * The encoded length is not the cap: base64 is a third larger than what it
 * encodes, so a string at the encoded limit can decode to more than the
 * protocol allows. The decoded size is computed from the encoded length and
 * the padding.
 */
export function isCiphertext(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > RELAY_MAX_CT_CHARS) return false;
  if (value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  return decodedLengthOf(value) <= RELAY_MAX_FRAME_BYTES;
}

/**
 * The number of bytes a base64 string decodes to.
 *
 * Computed from the encoded length and the padding — no decoding, so it
 * costs nothing on a message that is about to be rejected.
 */
export function decodedLengthOf(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

/**
 * Parse an envelope received from a peer.
 *
 * Strict on purpose: a peer is not trusted, so an unknown op or a malformed
 * field is dropped (and logged by the caller) rather than half-understood. A
 * partial understanding of a frame is worse than none — it would put a
 * ciphertext on the wire that the other end cannot open.
 */
export function parseRelayEnvelope(raw: unknown): RelayParseResult {
  if (!isPlainObject(raw)) return { ok: false, reason: 'not an object' };

  const op = raw['op'];
  if (typeof op !== 'string') return { ok: false, reason: 'missing op' };

  switch (op) {
    case 'open':
      if (!isId(raw['machine'])) return { ok: false, reason: 'open: invalid machine' };
      if (!isId(raw['room'])) return { ok: false, reason: 'open: invalid room' };
      return { ok: true, envelope: { op, machine: raw['machine'], room: raw['room'] } };

    case 'close':
      if (!isId(raw['room'])) return { ok: false, reason: 'close: invalid room' };
      return { ok: true, envelope: { op, room: raw['room'] } };

    case 'devices': {
      if (!isId(raw['machine'])) return { ok: false, reason: 'devices: invalid machine' };
      const devices = raw['devices'];
      if (!Array.isArray(devices)) return { ok: false, reason: 'devices: invalid devices' };
      if (devices.length > RELAY_MAX_DEVICES) {
        return { ok: false, reason: 'devices: too many devices' };
      }
      if (!devices.every(isId)) return { ok: false, reason: 'devices: invalid device id' };
      return { ok: true, envelope: { op, machine: raw['machine'], devices: devices.slice() } };
    }

    case 'frame': {
      if (!isId(raw['room'])) return { ok: false, reason: 'frame: invalid room' };
      if (!isCiphertext(raw['ct'])) return { ok: false, reason: 'frame: invalid ciphertext' };
      const device = raw['device'];
      if (device === undefined) {
        return { ok: true, envelope: { op, room: raw['room'], ct: raw['ct'] } };
      }
      if (!isId(device)) return { ok: false, reason: 'frame: invalid device' };
      return { ok: true, envelope: { op, room: raw['room'], device, ct: raw['ct'] } };
    }

    case 'pairOpen':
      if (!isId(raw['machine'])) return { ok: false, reason: 'pairOpen: invalid machine' };
      if (!isId(raw['pairId'])) return { ok: false, reason: 'pairOpen: invalid pairId' };
      return { ok: true, envelope: { op, machine: raw['machine'], pairId: raw['pairId'] } };

    case 'pairClose':
      if (!isId(raw['pairId'])) return { ok: false, reason: 'pairClose: invalid pairId' };
      return { ok: true, envelope: { op, pairId: raw['pairId'] } };

    case 'rooms': {
      const rooms = raw['rooms'];
      if (!Array.isArray(rooms)) return { ok: false, reason: 'rooms: invalid rooms' };
      if (rooms.length > RELAY_MAX_ROOMS) return { ok: false, reason: 'rooms: too many rooms' };
      if (!rooms.every(isId)) return { ok: false, reason: 'rooms: invalid room id' };
      return { ok: true, envelope: { op, rooms: rooms.slice() } };
    }

    case 'deviceJoined':
    case 'deviceLeft':
      if (!isId(raw['room'])) return { ok: false, reason: `${op}: invalid room` };
      if (!isId(raw['device'])) return { ok: false, reason: `${op}: invalid device` };
      return { ok: true, envelope: { op, room: raw['room'], device: raw['device'] } };

    case 'pairFrame':
      if (!isId(raw['pairId'])) return { ok: false, reason: 'pairFrame: invalid pairId' };
      if (!isCiphertext(raw['ct'])) return { ok: false, reason: 'pairFrame: invalid ciphertext' };
      return { ok: true, envelope: { op, pairId: raw['pairId'], ct: raw['ct'] } };

    case 'welcome': {
      const rev = raw['rev'];
      if (typeof rev !== 'number' || !Number.isInteger(rev) || rev < 1 || rev > 65_535) {
        return { ok: false, reason: 'welcome: invalid rev' };
      }
      return { ok: true, envelope: { op, rev } };
    }

    default:
      return { ok: false, reason: `unknown op: ${op}` };
  }
}

/**
 * Serialise an envelope to the JSON text that goes on the wire.
 *
 * The relay frames are JSON *text* frames, not binary: a text frame keeps
 * the relay's routing inspectable in a log and keeps the protocol readable
 * for anyone auditing what their own relay does.
 */
export function encodeRelayEnvelope(envelope: RelayEnvelope): string {
  return JSON.stringify(envelope);
}

/** The UTF-8 encoder, for measuring a text in bytes. */
const utf8Encoder = new TextEncoder();

/**
 * The size of a text in bytes, as UTF-8.
 *
 * A JavaScript string counts characters, not bytes, and the limit is in
 * bytes — a string of multi-byte characters is larger than it looks.
 */
export function byteLengthOfText(text: string): number {
  return utf8Encoder.encode(text).length;
}

/**
 * Parse an envelope from a WebSocket text frame.
 *
 * A frame that is not valid JSON is rejected the same way a malformed
 * envelope is — the peer is untrusted.
 *
 * The size is checked **before** the message is parsed: an oversized frame
 * must not cost a parse, and the contract puts the limit on the message, not
 * only on the ciphertext inside it.
 */
export function decodeRelayEnvelope(text: string): RelayParseResult {
  // The cheap bound comes first: the UTF-8 length is never smaller than the
  // number of UTF-16 code units, so a text that is already too long cannot
  // be small enough. An oversized message must not cost an encoding — let
  // alone a parse.
  if (text.length > RELAY_MAX_MESSAGE_BYTES) {
    return { ok: false, reason: 'the message is beyond the size limit' };
  }
  if (byteLengthOfText(text) > RELAY_MAX_MESSAGE_BYTES) {
    return { ok: false, reason: 'the message is beyond the size limit' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'not valid JSON' };
  }
  return parseRelayEnvelope(parsed);
}

/**
 * True when the ciphertext of an envelope is within the frame cap.
 *
 * Checked by the sender before it puts a frame on the wire, so an oversized
 * frame is refused at the source rather than dropped by the relay in the
 * middle of a connection. The same check the parser applies, so both ends
 * of the wire agree on where the limit is.
 */
export function isFrameWithinLimit(ct: string): boolean {
  return isCiphertext(ct);
}
