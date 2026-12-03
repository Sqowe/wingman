/**
 * The window's push notifications — what part 1's pieces add up to
 * (design doc §9).
 *
 * One per running Remote Control session: it knows the room, the relay it
 * runs on and the phones of the machine, and it answers the phones' push
 * messages — how push stands, a subscription, an unsubscription. When a
 * question is opened or a run finishes it asks the policy whether to send,
 * and sends to every paired phone that has a subscription.
 *
 * The sends are **one notice after another**: a burst of questions must not
 * open a burst of connections to the push services, and the topic makes a
 * newer notice replace an older one anyway.
 *
 * A subscription the push service says is gone is deleted — **only if it is
 * still the record that was sent to**, so that a phone that subscribed again
 * in the meantime keeps its new subscription, even at the same endpoint.
 *
 * The module does not import `vscode`: what it needs from the window comes in
 * as functions.
 */

import type { RemotePushProblem, RemotePushStatus } from '../shared/remote-messages';
import { buildPushNotice, decidePush, vapidSubject, type PushKind } from './push-policy';
import type { PushSender, PushSendRequest } from './push-sender';
import type { PushStore } from './push-store';
import { checkPushEndpoint, pushEndpointHost } from './push-subscription';

/** How the notifier is set up. */
export interface PushNotifierOptions {
  store: PushStore;
  sender: PushSender;
  /** The room this window opened. */
  room: string;
  /** The room's display name, read when a notice is built. */
  roomName: () => string | undefined;
  /** The relay's base URL, normalised. */
  relayBase: string;
  /** The ids of the paired phones — the ones that may be sent to. */
  deviceIds: () => readonly string[];
  /** Whether the VS Code window has the focus. */
  windowFocused: () => boolean;
  /** Whether a connected phone has the page on screen. */
  phoneVisible: () => boolean;
  /** `sqoweWingman.remote.notifyOnFinish`. */
  notifyOnFinish: () => boolean;
  now?: () => number;
  log?: (line: string) => void;
}

/** The window's push notifications. */
export class PushNotifier {
  private readonly _options: PushNotifierOptions;
  private readonly _now: () => number;
  /** The notices, one after another. */
  private _chain: Promise<unknown> = Promise.resolve();
  private _disposed = false;

  constructor(options: PushNotifierOptions) {
    this._options = options;
    this._now = options.now ?? Date.now;
  }

  /**
   * How push stands for a phone: the key to subscribe with, and whether the
   * host holds its subscription.
   *
   * The key pair is made here when there is none — a phone that asks is a
   * phone about to subscribe.
   */
  public async status(deviceId: string, problem?: RemotePushProblem): Promise<RemotePushStatus> {
    let publicKey: string;
    try {
      publicKey = (await this._options.store.vapidKeys()).publicKey;
    } catch (err) {
      this._log(`the push key pair is not available: ${String(err)}`);
      return { t: 'pushStatus', subscribed: false, problem: 'unavailable' };
    }
    const subscribed = await this._options.store.hasSubscription(deviceId);
    return {
      t: 'pushStatus',
      publicKey,
      subscribed,
      ...(problem !== undefined ? { problem } : {}),
    };
  }

  /** A phone subscribed. The answer is how push stands for it now. */
  public async subscribe(
    deviceId: string,
    subscription: unknown,
    vapidPublicKey: string,
  ): Promise<RemotePushStatus> {
    const endpoint =
      subscription && typeof subscription === 'object'
        ? (subscription as Record<string, unknown>)['endpoint']
        : undefined;
    const refused = checkPushEndpoint(endpoint);
    if (refused !== undefined) {
      this._log(`the push subscription of ${deviceId} is refused: ${refused}`);
      return this.status(deviceId, 'unsupported-service');
    }
    let kept = false;
    try {
      kept = await this._options.store.setSubscription(deviceId, subscription, vapidPublicKey);
    } catch (err) {
      this._log(`the push subscription of ${deviceId} could not be kept: ${String(err)}`);
      return this.status(deviceId, 'unavailable');
    }
    if (kept) {
      this._log(`the phone ${deviceId} turned notifications on (${pushEndpointHost(endpoint as string)})`);
      return this.status(deviceId);
    }
    return this.status(deviceId, 'refused');
  }

  /**
   * A phone unsubscribed — from one endpoint, or, without one, from whatever
   * the host holds for it: the phone's Turn off.
   */
  public async unsubscribe(deviceId: string, endpoint?: string): Promise<RemotePushStatus> {
    try {
      await this._options.store.deleteSubscription(deviceId, endpoint);
      this._log(`the phone ${deviceId} turned notifications off`);
    } catch (err) {
      this._log(`the push subscription of ${deviceId} could not be deleted: ${String(err)}`);
      return this.status(deviceId, 'unavailable');
    }
    return this.status(deviceId);
  }

  /**
   * A question was opened, or a run finished: send a notice, if the policy
   * says so. Resolves when it has gone out — or was not sent.
   */
  public notify(kind: PushKind, expiresAt?: number): Promise<void> {
    const run = this._chain.then(() => this._notifyNow(kind, expiresAt));
    this._chain = run.catch(() => undefined);
    return run.catch((err: unknown) => {
      this._log(`a push notification could not be sent: ${String(err)}`);
    });
  }

  /** The session is over: nothing more is sent. */
  public dispose(): void {
    this._disposed = true;
  }

  private async _notifyNow(kind: PushKind, expiresAt?: number): Promise<void> {
    if (this._disposed) return;
    const options = this._options;
    const decision = decidePush({
      kind,
      windowFocused: options.windowFocused(),
      phoneVisible: options.phoneVisible(),
      notifyOnFinish: options.notifyOnFinish(),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      now: this._now(),
    });
    if (!decision.send) return;
    // No key pair means no phone ever subscribed: none is made for a notice.
    const vapid = await options.store.existingVapidKeys();
    // Checked after **every** wait: a session that stopped meanwhile sends
    // nothing — not even a notice it had begun.
    if (this._disposed || !vapid) return;
    const notice = buildPushNotice({
      kind,
      room: options.room,
      roomName: options.roomName(),
      relayBase: options.relayBase,
    });
    const subject = vapidSubject(options.relayBase);
    for (const deviceId of options.deviceIds()) {
      if (this._disposed) return;
      // One phone at a time, and one phone's failure is its own: a damaged
      // subscription must not keep the notice from the other phones.
      try {
        await this._notifyDevice(
          deviceId,
          { notice, vapid, subject, urgency: decision.urgency },
          decision.ttlSeconds,
          expiresAt,
        );
      } catch (err) {
        this._log(`a push notification to ${deviceId} could not be sent: ${String(err)}`);
      }
    }
  }

  private async _notifyDevice(
    deviceId: string,
    request: Omit<PushSendRequest, 'subscription' | 'ttlSeconds'>,
    ttlSeconds: number,
    expiresAt: number | undefined,
  ): Promise<void> {
    const stored = await this._options.store.subscription(deviceId);
    if (this._disposed || !stored) return;
    // The time a question has left is taken **at the send**: the reads and
    // the phones before this one took time, and a notice must not outlive
    // the question it is about.
    let ttl = ttlSeconds;
    if (expiresAt !== undefined && Number.isFinite(expiresAt)) {
      const left = Math.ceil((expiresAt - this._now()) / 1000);
      if (left <= 0) return;
      ttl = Math.min(ttl, left);
    }
    const result = await this._options.sender.send({
      ...request,
      ttlSeconds: ttl,
      subscription: stored.subscription,
    });
    if (result.kind === 'gone' || result.kind === 'refused') {
      // Only the record that was sent to: a subscription made since is kept,
      // whether its endpoint is new or the same with new keys.
      await this._options.store.deleteIfUnchanged(stored);
    }
  }

  private _log(line: string): void {
    this._options.log?.(`[remote] ${line}`);
  }
}
