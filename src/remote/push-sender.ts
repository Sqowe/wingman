/**
 * Sending a push notification to one phone (design doc §9).
 *
 * The extension host sends it **itself**, straight to the browser's push
 * service — the relay is not involved. `web-push` (pure JavaScript) signs
 * the request with the machine's VAPID key (RFC 8292) and encrypts the
 * payload to the browser (RFC 8291); this module adds what the design asks
 * for around it:
 *
 *  - the endpoint is checked **again** before every send, whatever the
 *    store says (`push-subscription.ts`): only the known push services, over
 *    `https`;
 *  - a deadline on every request, so that a push service that does not
 *    answer does not hold the window;
 *  - a subscription the push service says is gone (`404`, `410`) is
 *    reported as such, and the caller deletes it;
 *  - no proxy and no agent: nothing from the environment changes where the
 *    request goes.
 *
 * The endpoint is a capability, so it is never logged — only its host.
 *
 * The module does not import `vscode`.
 */

import { sendNotification, WebPushError, type RequestOptions } from 'web-push';
import { checkPushEndpoint, pushEndpointHost, type PushSubscriptionRecord } from './push-subscription';
import type { VapidKeys } from './push-store';
import type { PushNotice } from './push-policy';

/** How long a push service is given to answer, in ms. */
export const PUSH_SEND_TIMEOUT_MS = 15_000;

/** What came of a send. */
export type PushSendResult =
  | { kind: 'sent'; statusCode: number }
  /** The push service no longer knows the subscription: delete it. */
  | { kind: 'gone'; statusCode: number }
  /** The endpoint is not one the host sends to. */
  | { kind: 'refused'; reason: string }
  /** It did not go out — try again with the next notice. */
  | { kind: 'failed'; reason: string };

/** The part of `web-push` the sender uses — a test gives its own. */
export type PushSendFunction = (
  subscription: PushSubscriptionRecord,
  payload: string,
  options: RequestOptions,
) => Promise<{ statusCode: number }>;

/** What one send needs. */
export interface PushSendRequest {
  subscription: PushSubscriptionRecord;
  notice: PushNotice;
  vapid: VapidKeys;
  /** The VAPID subject (`vapidSubject` in `push-policy.ts`). */
  subject: string;
  ttlSeconds: number;
  urgency: 'high' | 'normal';
}

/** How the sender is set up. */
export interface PushSenderOptions {
  send?: PushSendFunction;
  timeoutMs?: number;
  log?: (line: string) => void;
}

/** Sends one notification at a time, to one subscription. */
export class PushSender {
  private readonly _send: PushSendFunction;
  private readonly _timeoutMs: number;
  private readonly _log?: (line: string) => void;

  constructor(options: PushSenderOptions = {}) {
    this._send = options.send ?? ((subscription, payload, requestOptions) =>
      sendNotification(subscription, payload, requestOptions));
    this._timeoutMs = options.timeoutMs ?? PUSH_SEND_TIMEOUT_MS;
    this._log = options.log;
  }

  /** Send a notification. Never throws: what happened is the result. */
  public async send(request: PushSendRequest): Promise<PushSendResult> {
    const refused = checkPushEndpoint(request.subscription.endpoint);
    if (refused !== undefined) return { kind: 'refused', reason: refused };
    const host = pushEndpointHost(request.subscription.endpoint);
    const options: RequestOptions = {
      vapidDetails: {
        subject: request.subject,
        publicKey: request.vapid.publicKey,
        privateKey: request.vapid.privateKey,
      },
      TTL: Math.max(0, Math.floor(request.ttlSeconds)),
      urgency: request.urgency,
      topic: request.notice.topic,
      contentEncoding: 'aes128gcm',
      timeout: this._timeoutMs,
    };
    try {
      const response = await withDeadline(
        this._send(request.subscription, request.notice.payload, options),
        // A little longer than the socket's own timeout: that one answers
        // first, and this is for a request that hangs anywhere else.
        this._timeoutMs + 1_000,
      );
      return { kind: 'sent', statusCode: response.statusCode };
    } catch (err) {
      const status = statusOf(err);
      if (status === 404 || status === 410) {
        this._log?.(`[remote] ${host} no longer knows a push subscription (${status})`);
        return { kind: 'gone', statusCode: status };
      }
      const reason = status !== undefined ? `${host} answered ${status}` : `${host}: ${errorText(err)}`;
      this._log?.(`[remote] a push notification did not go out: ${reason}`);
      return { kind: 'failed', reason };
    }
  }
}

/** The status a push service answered with, if it answered. */
function statusOf(err: unknown): number | undefined {
  if (err instanceof WebPushError) return err.statusCode;
  if (err && typeof err === 'object' && typeof (err as { statusCode?: unknown }).statusCode === 'number') {
    return (err as { statusCode: number }).statusCode;
  }
  return undefined;
}

/**
 * An error's own message — never the whole object: `WebPushError` carries
 * the endpoint, which is a capability.
 */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : 'the request failed';
}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer in time')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
