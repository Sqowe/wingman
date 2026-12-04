/**
 * A phone's push subscription — what the host accepts, and where it may send.
 *
 * The subscription comes **from the phone** (`pushSubscribe`, design doc
 * §9), and its `endpoint` is an address the extension host will POST to.
 * Taken as it is, a paired phone could make the computer send requests to
 * any address it likes. So the endpoint must belong to one of the known
 * browser push services, over `https`, on the default port, written the one
 * way a URL can be written:
 *
 *  - `fcm.googleapis.com` — Chrome, Edge on Android, Samsung Internet, Opera;
 *  - `*.push.apple.com` — Safari, and the Home Screen web app on iOS;
 *  - `updates.push.services.mozilla.com` — Firefox;
 *  - `*.notify.windows.com` — Edge on Windows.
 *
 * Anything else is refused. (Decided with the user, 2026-11-30.)
 *
 * **The endpoint must be canonical.** `web-push` takes the address apart
 * with Node's legacy `url.parse`, and this module with the WHATWG `URL`; the
 * two read some addresses differently (`https://evil\@fcm.googleapis.com`
 * is `evil` to one of them). An endpoint is accepted only when `URL` writes
 * it back exactly as it came, without credentials and without a port — and
 * for such an address the two parsers agree.
 *
 * The keys are checked too: `p256dh` is the browser's P-256 public key (65
 * bytes, uncompressed), `auth` its 16-byte secret (RFC 8291). A key of
 * another length would only fail later, inside the encryption.
 *
 * Pure: no `vscode` import, no I/O.
 */

/** The longest endpoint accepted, in characters. Real ones are about 200–500. */
export const PUSH_MAX_ENDPOINT_CHARS = 2_048;

/** The push services a subscription may name — exact hosts. */
const PUSH_HOSTS: readonly string[] = ['fcm.googleapis.com', 'updates.push.services.mozilla.com'];

/** The push services a subscription may name — host suffixes (one label or more before them). */
const PUSH_HOST_SUFFIXES: readonly string[] = ['.push.apple.com', '.notify.windows.com'];

/** How many bytes the browser's public key is: an uncompressed P-256 point. */
const P256DH_BYTES = 65;

/** How many bytes the browser's auth secret is (RFC 8291 §3.2). */
const AUTH_BYTES = 16;

/** A push subscription as the host keeps it — and sends to. */
export interface PushSubscriptionRecord {
  /** The push service's address for this browser. */
  endpoint: string;
  /** When the browser says the subscription ends, epoch ms; absent when it does not say. */
  expirationTime?: number;
  keys: {
    /** The browser's P-256 public key, base64url. */
    p256dh: string;
    /** The browser's auth secret, base64url. */
    auth: string;
  };
}

/** The outcome of reading a subscription. */
export type PushSubscriptionParseResult =
  | { ok: true; subscription: PushSubscriptionRecord }
  | { ok: false; reason: string };

/**
 * Whether an endpoint may be sent to: a known push service, over `https`,
 * written canonically. Returns the reason when it may not.
 */
export function checkPushEndpoint(endpoint: unknown): string | undefined {
  if (typeof endpoint !== 'string' || endpoint === '') return 'no endpoint';
  if (endpoint.length > PUSH_MAX_ENDPOINT_CHARS) return 'the endpoint is too long';
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return 'the endpoint is not a URL';
  }
  if (url.protocol !== 'https:') return 'the endpoint is not https';
  if (url.username !== '' || url.password !== '') return 'the endpoint carries credentials';
  if (url.port !== '') return 'the endpoint names a port';
  // The one way of writing it: what `URL` reads is what `url.parse` reads.
  if (url.href !== endpoint) return 'the endpoint is not written canonically';
  if (!isPushServiceHost(url.hostname)) return 'the endpoint is not a known push service';
  return undefined;
}

/** Whether a host is one of the known push services. */
export function isPushServiceHost(hostname: string): boolean {
  if (PUSH_HOSTS.includes(hostname)) return true;
  return PUSH_HOST_SUFFIXES.some(
    (suffix) => hostname.length > suffix.length && hostname.endsWith(suffix),
  );
}

/**
 * Read a subscription the phone sent — or one the host stored.
 *
 * A **fresh** object is built from what was checked: a field the phone
 * added is not kept, and nothing that was not checked reaches `web-push`.
 */
export function parsePushSubscription(raw: unknown): PushSubscriptionParseResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'the subscription is not an object' };
  }
  const record = raw as Record<string, unknown>;
  const endpoint = record['endpoint'];
  const refused = checkPushEndpoint(endpoint);
  if (refused !== undefined) return { ok: false, reason: refused };

  const keys = record['keys'];
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) {
    return { ok: false, reason: 'the subscription has no keys' };
  }
  const p256dh = (keys as Record<string, unknown>)['p256dh'];
  const auth = (keys as Record<string, unknown>)['auth'];
  const publicKey = base64UrlBytes(p256dh);
  if (!publicKey || publicKey.length !== P256DH_BYTES || publicKey[0] !== 0x04) {
    return { ok: false, reason: 'the subscription has no usable p256dh key' };
  }
  const secret = base64UrlBytes(auth);
  if (!secret || secret.length !== AUTH_BYTES) {
    return { ok: false, reason: 'the subscription has no usable auth secret' };
  }

  const expiration = record['expirationTime'];
  if (
    expiration !== undefined &&
    expiration !== null &&
    (typeof expiration !== 'number' || !Number.isFinite(expiration) || expiration < 0)
  ) {
    return { ok: false, reason: 'the subscription has an invalid expirationTime' };
  }

  return {
    ok: true,
    subscription: {
      endpoint: endpoint as string,
      ...(typeof expiration === 'number' ? { expirationTime: expiration } : {}),
      // Kept without padding — the form a browser gives them in.
      keys: { p256dh: (p256dh as string).replace(/=+$/, ''), auth: (auth as string).replace(/=+$/, '') },
    },
  };
}

/**
 * The host of an endpoint, for the log.
 *
 * The endpoint itself is a capability — whoever has it can send to the
 * phone (with the VAPID key) — so the log names the push service only.
 */
export function pushEndpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return 'an unknown push service';
  }
}

/** Decode base64url (padding allowed); undefined when it is not. */
function base64UrlBytes(value: unknown): Uint8Array | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return undefined;
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return undefined;
  return new Uint8Array(Buffer.from(value, 'base64url'));
}
