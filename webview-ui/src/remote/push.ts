/**
 * The phone's side of push notifications (design doc §9).
 *
 * The computer sends a notification when the agent needs an answer or has
 * finished; this module is what lets it. It asks the computer how push
 * stands (`pushQuery` → `pushStatus`, with the key to subscribe with),
 * subscribes the browser when the user taps **Turn on notifications**, and
 * hands the subscription to the computer (`pushSubscribe`).
 *
 * ## The computer is the one record of "on"
 *
 * A phone is notified when the computer holds a subscription of it — nothing
 * else counts. So:
 *
 * - **Turn off** tells the computer to drop this phone's subscription,
 *   whichever it is (`pushUnsubscribe` without an endpoint), and shows off
 *   only once the computer says so. Only **then** is the browser's own copy
 *   removed — a copy the computer no longer holds is never sent to, and one
 *   it still holds must stay, or notifications would stop while the page
 *   says on. A turn-off that could not reach the computer, or that it did
 *   not confirm, says so, and the button tries again — the page goes on
 *   showing "on", which is true.
 * - **At start**, only when the computer says it holds a subscription is
 *   the browser's checked: given again (the browser may have renewed it),
 *   or made again for a new key, or made again because the browser dropped
 *   it. When the computer holds none, nothing happens until a tap.
 *
 * ## The browser's rules
 *
 * - **A tap asks.** Safari shows the permission prompt only from a user
 *   gesture, and consumes the gesture: `subscribe()` is called straight from
 *   the tap, with nothing awaited before it — the push manager and the key are
 *   ready beforehand.
 * - **Once granted, quietly.** With the permission granted, subscribing needs
 *   no gesture, which is what the start's renewals use.
 * - **iPhone: the Home Screen app only.** A Safari tab on an iPhone has no
 *   notifications at all; the page says so.
 * - **One registration per computer.** A service worker registration holds
 *   one subscription, made with one key, and every computer has its own key.
 *   A loader of version 2 hands each computer's UI a registration of its own
 *   (`pushRegistration()`), and only that one is used — the page's shared one
 *   would let each computer push the others' subscriptions out. A phone that
 *   subscribed under loader 1 is subscribed again on its computer's own
 *   registration by the start's renewal, and the computer keeps the newer.
 *
 * ## One step at a time
 *
 * Every request carries a number of the phone's own (`ref`), and the host's
 * answer carries it back: an answer is matched to its request by the number,
 * never by when it came — the start's question and a turn-off can both be
 * out, and each waits for its own answer. (The host also answers one
 * phone's messages in the order they came.)
 *
 * The renewal is the **start's** — once the user has tapped, nothing is
 * renewed for the rest of the run: the tap was the user's word, and an
 * answer to a question sent before the tap must not undo it. A renewal begun
 * before a tap stands down after each wait. Taps and the renewal share one
 * queue. The question to the computer goes again when the connection comes
 * back, and — with a growing pause — when it could not be sent or was not
 * answered.
 *
 * Any window of the computer can answer: the key pair and the subscriptions
 * are the machine's, not a window's. The open window is asked, else the first
 * window that is ready.
 *
 * The messages travel as the UI's own (`sendInner`, `onOther`): the loader in
 * the user's relay passes on what it does not know, so push needed no new
 * loader.
 */

import {
  base64UrlDecode,
  parseRemoteInnerMessage,
  type LoaderPushRegistration,
  type RemotePushStatus,
  type WingmanLoaderApi,
} from '@sqowe/remote-protocol';

/** What the browser offers for push. */
export type PushSupport =
  /** Notifications and a push manager are there. */
  | 'available'
  /** An iPhone or iPad in a browser tab: only the Home Screen app has push. */
  | 'needs-home-screen'
  /** This browser has no push. */
  | 'unsupported';

/** The parts of a browser's `PushSubscription` this module uses. */
export interface PushSubscriptionLike {
  readonly endpoint: string;
  readonly options?: { readonly applicationServerKey?: ArrayBuffer | null };
  toJSON(): unknown;
  unsubscribe(): Promise<boolean>;
}

/** The parts of a browser's `PushManager` this module uses. */
export interface PushManagerLike {
  getSubscription(): Promise<PushSubscriptionLike | null>;
  subscribe(options: {
    userVisibleOnly: true;
    applicationServerKey: Uint8Array;
  }): Promise<PushSubscriptionLike>;
}

/** The browser, as far as push is concerned — a test gives its own. */
export interface PushPlatform {
  support(): PushSupport;
  /** `Notification.permission`. */
  permission(): 'default' | 'granted' | 'denied';
  /**
   * The push manager to subscribe with.
   *
   * A loader of version 2 gives every computer a service worker
   * registration of its own: a registration holds one subscription, and
   * every computer signs its pushes with its own key. So the manager is
   * that registration's — never the page's, which every computer shares,
   * and through which one computer's subscription would push another's out;
   * a loader of version 2 that offers no such registration gives no push.
   * An older loader has the one computer: the page's service worker's
   * manager, else the page's own.
   */
  pushManager(loader: WingmanLoaderApi): Promise<PushManagerLike | undefined>;
}

/** What the notifications section shows. */
export type PushView =
  | { kind: 'checking' }
  | { kind: 'needs-home-screen' }
  | { kind: 'unsupported' }
  /** The user said no — only the phone's settings can change it. */
  | { kind: 'blocked' }
  | { kind: 'off'; message?: string }
  | { kind: 'on'; message?: string }
  | { kind: 'busy' }
  /** The computer cannot send notifications, for a reason the user can read. */
  | { kind: 'unavailable'; message: string };

/**
 * How long the service worker is waited for — before the page's own push
 * manager is tried, or, with a loader of version 2, before push is given up
 * for this run.
 */
const WORKER_WAIT_MS = 10_000;

/** How long an answer is waited for before the question goes again. */
export const PUSH_ANSWER_WAIT_MS = 15_000;

/** The first pause before a question that failed goes again, and the longest. */
export const PUSH_RETRY_BASE_MS = 5_000;
export const PUSH_RETRY_CAP_MS = 60_000;

/** The browser's push, as it is. */
export const browserPushPlatform: PushPlatform = {
  support() {
    const scope = globalThis as unknown as Record<string, unknown>;
    const hasNotification = typeof scope['Notification'] === 'function';
    const hasWorkerPush =
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      typeof scope['PushManager'] === 'function';
    const hasPagePush = scope['pushManager'] !== undefined;
    if (hasNotification && (hasWorkerPush || hasPagePush)) return 'available';
    // WebKit tells a tab from the Home Screen app with `standalone`.
    const nav = navigator as Navigator & { standalone?: boolean };
    if (nav.standalone === false) return 'needs-home-screen';
    return 'unsupported';
  },
  permission() {
    const permission = (globalThis as { Notification?: { permission?: string } }).Notification
      ?.permission;
    return permission === 'granted' || permission === 'denied' ? permission : 'default';
  },
  async pushManager(loader) {
    // Loader 2 and later: this computer's own registration, and nothing
    // else — such a loader may be paired with several computers, and the
    // page's push managers are shared by all of them. A loader that offers
    // no registration of the computer's own has no push for its UI.
    if (loader.apiVersion >= 2) {
      if (typeof loader.pushRegistration !== 'function') return undefined;
      const ask = loader.pushRegistration.bind(loader);
      return machinePushManager(ask, WORKER_WAIT_MS);
    }
    if ('serviceWorker' in navigator) {
      const registration = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), WORKER_WAIT_MS)),
      ]).catch(() => undefined);
      if (registration?.pushManager) return registration.pushManager as unknown as PushManagerLike;
    }
    // Declarative Web Push: Safari 18.4 and later subscribe without a worker.
    const pagePush = (globalThis as { pushManager?: unknown }).pushManager;
    return pagePush ? (pagePush as PushManagerLike) : undefined;
  },
};

/** The parts of a service worker a registration's state is read from — the browser's has them. */
interface WorkerLike {
  readonly state: string;
  addEventListener(type: 'statechange', listener: () => void): void;
  removeEventListener(type: 'statechange', listener: () => void): void;
}

/** What a registration says about its workers — the browser's `ServiceWorkerRegistration` says it. */
interface WorkerStates {
  readonly active?: unknown;
  readonly installing?: WorkerLike | null;
  readonly waiting?: WorkerLike | null;
}

/**
 * This computer's own push manager, from a loader of version 2.
 *
 * The loader hands over the registration as the browser made it, and a
 * new one's worker may still be starting. A push manager subscribes only
 * through a registration whose worker is active — the browser refuses
 * otherwise, with the `InvalidStateError` a subscription made with another
 * key also gives — so the worker is waited for. Undefined when the loader
 * has no registration for this computer, or it is not running within
 * `waitMs`: the page's own push manager is not the fallback, since every
 * computer shares it.
 */
async function machinePushManager(
  ask: () => Promise<LoaderPushRegistration | undefined>,
  waitMs: number,
): Promise<PushManagerLike | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs);
  });
  try {
    const registration = await Promise.race([ask().catch(() => undefined), expired]);
    if (!registration) return undefined;
    return (await workerRunning(registration, expired)) ? registration.pushManager : undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether the registration's worker is active, or becomes active before
 * `expired`. A registration that does not say how its worker stands is
 * taken at its word.
 */
function workerRunning(registration: LoaderPushRegistration, expired: Promise<unknown>): Promise<boolean> {
  const states = registration as LoaderPushRegistration & WorkerStates;
  if (!('active' in states) || states.active) return Promise.resolve(true);
  const worker = states.installing ?? states.waiting;
  if (!worker || worker.state === 'redundant') return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (running: boolean): void => {
      worker.removeEventListener('statechange', onChange);
      resolve(running);
    };
    // The registration's active worker is set as the worker starts
    // activating — the moment it can subscribe.
    const onChange = (): void => {
      if (states.active) finish(true);
      else if (worker.state === 'redundant') finish(false);
    };
    worker.addEventListener('statechange', onChange);
    void expired.then(() => finish(false));
  });
}

/** The phone's push notifications. */
export class PushController {
  private readonly _loader: WingmanLoaderApi;
  private readonly _platform: PushPlatform;
  private readonly _listeners = new Set<() => void>();
  private _stops: Array<() => void> = [];
  /** Moves on with every start and stop: work of an earlier run changes nothing. */
  private _run = 0;
  private _running = false;
  /** The push manager — resolved at start, so that a tap need not wait for it. */
  private _manager?: PushManagerLike;
  private _managerState: 'loading' | 'ready' | 'failed' = 'loading';
  /** The last word from the computer — the one record of "on". */
  private _status?: RemotePushStatus;
  /** Whether a question is out. */
  private _asking = false;
  /** The numbers of every try of the question that is out. */
  private readonly _askRefs = new Set<number>();
  /**
   * The number of the latest request that changes what the computer holds —
   * a subscribe or a turn-off. A question asked before it says what the
   * computer held before, and answers nothing asked after it.
   */
  private _changeRef = 0;
  /** The numbers of the subscriptions this run gave — their answers are taken. */
  private readonly _tapRefs = new Set<number>();
  /**
   * The number of the request whose answer the shown status is. Numbers
   * grow with every request, so an answer to an older request than the one
   * shown says less than what is shown: it does not replace it.
   */
  private _statusRef = 0;
  /** The phone's numbers for its requests — the host echoes them in its answers. */
  private _nextRef = 1;
  /**
   * Whether the computer is to be asked: set at start and whenever the
   * connection comes back, cleared by an answer. A window that becomes ready
   * asks while it is set.
   */
  private _needsAnswer = false;
  private _retryMs = 0;
  private _retryTimer?: ReturnType<typeof setTimeout>;
  private _answerTimer?: ReturnType<typeof setTimeout>;
  private _online = false;
  /** A tap is under way. */
  private _busy = false;
  /**
   * Moves on with every tap: a renewal begun before a tap stands down — the
   * user's newer wish decides, and the next answer brings things in step.
   */
  private _taps = 0;
  /** The taps there had been when this run started. */
  private _tapsAtStart = 0;
  /**
   * Whether the message is a failed turn-off's: kept until the next tap,
   * whatever the computer answers meanwhile.
   */
  private _keepMessage = false;
  /** What went wrong on the phone's side — shown until the next tap, or the computer's next answer. */
  private _message?: string;
  /** Taps and renewals, one after another. */
  private _chain: Promise<unknown> = Promise.resolve();
  /** A turn-off waiting for the computer's word: its number, and how to end the wait. */
  private _awaitingOff?: { ref: number; finish: (status: RemotePushStatus | undefined) => void };
  /** Subscribe sends waiting for either their send or the computer's answer, by request number. */
  private readonly _subscribeWaits = new Map<number, (status: RemotePushStatus | undefined) => void>();
  private _view: PushView = { kind: 'checking' };

  constructor(loader: WingmanLoaderApi, platform: PushPlatform = browserPushPlatform) {
    this._loader = loader;
    this._platform = platform;
  }

  /**
   * Listen to the loader and ask the computer. Can be called again after
   * {@link stop} — React runs an effect twice in development.
   */
  public start(): void {
    if (this._running) return;
    this._running = true;
    const run = ++this._run;
    // A fresh start: what an earlier run heard is not this one's to act on —
    // the computer is asked again.
    this._status = undefined;
    this._statusRef = 0;
    this._message = undefined;
    this._keepMessage = false;
    this._retryMs = 0;
    this._needsAnswer = true;
    this._tapsAtStart = this._taps;
    // A new run never waits for an old run's stuck operation. The run guards
    // still keep that old operation from changing this run's state.
    this._chain = Promise.resolve();
    if (this._platform.support() !== 'available') {
      this._update();
      return;
    }
    this._managerState = 'loading';
    void this._platform.pushManager(this._loader).then(
      (manager) => {
        if (run !== this._run) return;
        this._manager = manager;
        this._managerState = manager ? 'ready' : 'failed';
        // The answer may have come first: the renewal runs now.
        if (manager && this._status) this._queueRenewal();
        this._update();
      },
      () => {
        if (run !== this._run) return;
        this._managerState = 'failed';
        this._update();
      },
    );
    this._online = this._loader.connection().kind === 'online';
    this._stops = [
      this._loader.onOther((_room, message) => {
        if (run === this._run) this._onMessage(message);
      }),
      this._loader.onRooms(() => {
        // A window to talk to, where there was none: ask it.
        if (run === this._run && this._needsAnswer && !this._asking) this._ask();
      }),
      this._loader.onConnection((state) => {
        if (run !== this._run) return;
        const online = state.kind === 'online';
        const back = online && !this._online;
        this._online = online;
        // Back online: whatever was asked before may never have arrived.
        if (back) {
          this._needsAnswer = true;
          this._ask();
        }
      }),
    ];
    this._ask();
    this._update();
  }

  public stop(): void {
    if (!this._running) return;
    this._running = false;
    this._run += 1;
    this._clearTimers();
    for (const stop of this._stops.splice(0)) stop();
    this._busy = false;
    this._asking = false;
    this._askRefs.clear();
    this._tapRefs.clear();
    this._awaitingOff?.finish(undefined);
    for (const finish of [...this._subscribeWaits.values()]) finish(undefined);
  }

  public view(): PushView {
    return this._view;
  }

  public onChange(listener: () => void): () => void {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  /**
   * Turn notifications on — **from the tap**: the browser asks for the
   * permission only then, so `subscribe()` is the first thing that happens.
   */
  public turnOn(): Promise<void> {
    // A second tap while the first is under way changes nothing.
    if (this._busy || !this._running) return Promise.resolve();
    const manager = this._manager;
    const key = this._status?.publicKey;
    const room = this._room();
    const keyBytes = key ? decodeKey(key) : undefined;
    if (!manager || !key || !room || !keyBytes) {
      this._message = 'Not ready yet — try again in a moment.';
      this._update();
      return Promise.resolve();
    }
    const run = this._run;
    this._taps += 1;
    this._busy = true;
    this._message = undefined;
    this._keepMessage = false;
    this._update();
    // Called now, inside the tap — nothing is awaited before it. Its failure
    // is taken in hand at once, and dealt with in the queue.
    const subscribing = manager
      .subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes })
      .then(
        (subscription) => ({ subscription }),
        (error: unknown) => ({ error }),
      );
    return this._enqueue(async () => {
      try {
        const first = await subscribing;
        if (run !== this._run) return;
        let subscription: PushSubscriptionLike;
        if ('subscription' in first) {
          subscription = first.subscription;
        } else {
          // A subscription for another key is in the way: it goes, and the
          // permission — granted, or it would not be there — needs no tap.
          if (errorName(first.error) !== 'InvalidStateError') throw first.error;
          const existing = await manager.getSubscription();
          if (run !== this._run) return;
          if (existing) {
            await existing.unsubscribe();
            if (run !== this._run) return;
          }
          subscription = await manager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: keyBytes,
          });
        }
        if (run !== this._run) return;
        const given = await this._give(room, subscription, key);
        if (run !== this._run) return;
        if (!given) {
          this._message = 'Not sent — the phone is not connected to the computer.';
        }
      } catch (err) {
        if (run !== this._run) return;
        this._message =
          errorName(err) === 'NotAllowedError'
            ? 'Notifications were not allowed.'
            : 'Notifications could not be turned on.';
      } finally {
        if (run === this._run) {
          this._busy = false;
          this._update();
        }
      }
    });
  }

  /**
   * Turn notifications off: the computer is told to drop this phone's
   * subscription, whichever it is — the page shows off once it says so. The
   * browser's own copy goes too, as a courtesy.
   */
  public turnOff(): Promise<void> {
    if (this._busy || !this._running) return Promise.resolve();
    const room = this._room();
    if (!room) {
      this._message = 'Not sent — the phone is not connected to the computer. Try again.';
      this._update();
      return Promise.resolve();
    }
    const run = this._run;
    this._taps += 1;
    this._busy = true;
    this._message = undefined;
    this._keepMessage = false;
    this._update();
    return this._enqueue(async () => {
      try {
        // The computer's word is waited for from before the message leaves:
        // its answer may come back before `sendInner` resolves. Its own
        // answer — matched by number — and no other.
        const ref = this._nextRef++;
        this._changeRef = ref;
        const confirmed = this._waitForOff(ref);
        const answer = confirmed.then((status) => ({ kind: 'answer' as const, status }));
        // The send and the confirmation share the deadline that just began.
        // A stuck send cannot leave the controller busy, and a confirmation
        // can finish the operation while the send is still pending. The send
        // is caught here even when the answer wins, so it cannot reject later.
        const sending = (async (): Promise<boolean> => {
          try {
            return await this._loader.sendInner(room, { t: 'pushUnsubscribe', ref });
          } catch {
            return false;
          }
        })();
        const first = await Promise.race([
          answer,
          sending.then((sent) => ({ kind: 'sent' as const, sent })),
        ]);
        if (run !== this._run) return;
        if (first.kind === 'sent' && !first.sent) {
          this._awaitingOff?.finish(undefined);
          // The computer still holds it: the page still says on, which is
          // true, and the button tries again.
          this._message = 'Not sent — the phone is not connected to the computer. Try again.';
          return;
        }
        const status = first.kind === 'answer' ? first.status : (await answer).status;
        if (run !== this._run) return;
        if (!status) {
          // No word: what the computer holds is not known. It is asked; the
          // browser's copy stays — the computer may still send to it.
          this._message = 'The computer did not answer. Try again.';
          this._needsAnswer = true;
          this._ask();
          return;
        }
        if (status.subscribed || status.problem !== undefined) {
          // The computer kept it, or refused, or could not say for certain
          // (its store failed): the browser keeps its copy too, and the page
          // says so, with the button to try again. Only a store that failed
          // leaves what it holds unknown — then the computer is asked; its
          // answer is shown, and the turn-off's word stays with it.
          this._message = 'The computer could not turn notifications off. Try again.';
          this._keepMessage = true;
          if (status.problem === 'unavailable') {
            this._needsAnswer = true;
            this._ask();
          }
          return;
        }
        // Confirmed: the browser's copy is let go — it is never sent to now.
        try {
          const subscription = await this._manager?.getSubscription();
          if (run !== this._run) return;
          await subscription?.unsubscribe();
        } catch {
          // A copy the computer no longer holds is never sent to.
        }
      } finally {
        if (run === this._run) {
          this._busy = false;
          this._update();
        }
      }
    });
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /**
   * The computer's answer to the turn-off numbered `ref` — or nothing, when
   * the one send-and-confirm deadline runs out. Any other answer (the start's
   * question's, say) leaves the wait as it is.
   */
  private _waitForOff(ref: number): Promise<RemotePushStatus | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(undefined), PUSH_ANSWER_WAIT_MS);
      const finish = (status: RemotePushStatus | undefined): void => {
        clearTimeout(timer);
        if (this._awaitingOff?.finish === finish) this._awaitingOff = undefined;
        resolve(status);
      };
      this._awaitingOff = { ref, finish };
    });
  }

  /**
   * The computer's answer to a subscribe, or nothing at the send's one
   * deadline. A send that completed also ends this wait.
   */
  private _waitForSubscribe(ref: number): Promise<RemotePushStatus | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(undefined), PUSH_ANSWER_WAIT_MS);
      const finish = (status: RemotePushStatus | undefined): void => {
        clearTimeout(timer);
        if (this._subscribeWaits.get(ref) === finish) this._subscribeWaits.delete(ref);
        resolve(status);
      };
      this._subscribeWaits.set(ref, finish);
    });
  }

  /** The room to talk to: the open one when it is ready, else the first that is. */
  private _room(): string | undefined {
    const ready = this._loader.rooms().filter((info) => info.state === 'ready');
    const open = this._loader.openRoomId();
    if (open !== undefined && ready.some((info) => info.room === open)) return open;
    return ready[0]?.room;
  }

  /** Ask the computer how push stands — now. */
  private _ask(): void {
    if (!this._running) return;
    this._clearTimers();
    const room = this._room();
    // No window ready: a window that becomes ready asks (`_needsAnswer`).
    if (room === undefined) {
      this._asking = false;
      return;
    }
    this._asking = true;
    // Each try has a number of its own; the answer to any try of this
    // question is its answer — but a try sent before the latest change
    // answers what the computer held before it, and is no try of this one.
    for (const earlier of [...this._askRefs]) {
      if (earlier < this._changeRef) this._askRefs.delete(earlier);
    }
    const ref = this._nextRef++;
    this._askRefs.add(ref);
    const run = this._run;
    let failedOnce = false;
    const failed = (): void => {
      if (run !== this._run || !this._asking || failedOnce) return;
      failedOnce = true;
      this._clearTimers();
      this._retryMs =
        this._retryMs === 0 ? PUSH_RETRY_BASE_MS : Math.min(this._retryMs * 2, PUSH_RETRY_CAP_MS);
      // Still asking: an answer that arrives during the pause is the answer.
      this._retryTimer = setTimeout(() => this._ask(), this._retryMs);
    };
    this._answerTimer = setTimeout(failed, PUSH_ANSWER_WAIT_MS);
    this._loader.sendInner(room, { t: 'pushQuery', ref }).then(
      (sent) => {
        if (!sent) failed();
      },
      failed,
    );
  }

  private _clearTimers(): void {
    if (this._retryTimer) clearTimeout(this._retryTimer);
    if (this._answerTimer) clearTimeout(this._answerTimer);
    this._retryTimer = undefined;
    this._answerTimer = undefined;
  }

  private _onMessage(raw: Record<string, unknown>): void {
    if (raw['t'] !== 'pushStatus') return;
    const parsed = parseRemoteInnerMessage(raw);
    if (!parsed.ok || parsed.message.t !== 'pushStatus') return;
    const status = parsed.message;
    const ref = status.ref;
    // Every request of this phone is numbered, and the host answers with
    // the number: a status without one answers nothing this phone asked.
    if (ref === undefined) return;
    // An answer to the question that is out — to any of its tries.
    const answersQuestion = this._asking && this._askRefs.has(ref);
    if (answersQuestion) {
      this._asking = false;
      this._askRefs.clear();
      this._clearTimers();
      this._retryMs = 0;
    }
    // The answer to an older question that is no longer out says nothing a
    // newer answer has not: it is let go.
    else if (!this._ownsRef(ref)) {
      return;
    }
    this._needsAnswer = false;
    // A subscribe's answer can finish its operation even when the send is
    // still pending. The status itself is handled below as usual.
    this._subscribeWaits.get(ref)?.(status);
    if (this._awaitingOff?.ref === ref) {
      this._awaitingOff.finish(status);
      // A turn-off is a transaction: a clean no turns the page off, and
      // "it kept the subscription" is the computer's own word, shown as on.
      // An answer with a problem says nothing certain (its store failed, or
      // it refused): the page shows on — the computer may still send — with
      // the turn-off's own word and its button to try again. The number
      // moves on either way, so that older answers stay older.
      if (status.problem !== undefined) {
        this._statusRef = Math.max(this._statusRef, ref);
        if (this._status) {
          const { problem: _dropped, ...held } = this._status;
          this._status = { ...held, subscribed: true };
        }
        this._update();
        return;
      }
    }
    // Older than what is shown — the question that went out before a
    // turn-off, answered after it: it is let go, the turn-off's word stands.
    if (ref < this._statusRef) {
      this._update();
      return;
    }
    this._statusRef = ref;
    this._status = status;
    // The computer has answered: a word of the phone's own about not
    // reaching it is out of date. One said during a tap belongs to the tap.
    // A failed turn-off keeps its word while the computer says on or cannot
    // say — but a newer, clean off is the confirmation that ended it.
    if (this._keepMessage && !status.subscribed && status.problem === undefined) {
      this._keepMessage = false;
      this._message = undefined;
    } else if (!this._busy && !this._keepMessage) {
      this._message = undefined;
    }
    this._update();
    // The answer to a question: the browser's copy is renewed if the
    // computer holds one — before the user has tapped only.
    if (answersQuestion) this._queueRenewal();
  }

  /**
   * Whether an answer's number is one this run is waiting for: a turn-off's,
   * a tap's subscribe. The answers to the question are matched above.
   */
  private _ownsRef(ref: number): boolean {
    return this._awaitingOff?.ref === ref || this._tapRefs.has(ref);
  }

  /**
   * Queue a renewal, bound to the taps there have been so far — none: after
   * the first tap of a run, the user's word stands, and nothing is renewed.
   */
  private _queueRenewal(): void {
    if (this._taps !== this._tapsAtStart) return;
    const taps = this._taps;
    void this._enqueue(() => this._renew(taps));
  }

  /**
   * At start, while the computer holds a subscription of this phone: give it
   * the browser's again — renewed, or made again for a new key, or made again
   * because the browser dropped it. Quietly, so only with the permission
   * granted. While the computer holds none, nothing happens.
   */
  private async _renew(taps: number): Promise<void> {
    const run = this._run;
    const status = this._status;
    const statusRef = this._statusRef;
    // Current while no start, stop, tap or newer computer answer came since
    // it was queued. The status that authorized the renewal still decides.
    const current = (): boolean =>
      run === this._run &&
      taps === this._taps &&
      this._statusRef === statusRef &&
      this._status === status;
    const manager = this._manager;
    if (!current() || !status?.subscribed || !status.publicKey || !manager) return;
    if (taps !== this._tapsAtStart) return;
    if (this._platform.permission() !== 'granted') return;
    const room = this._room();
    const keyBytes = decodeKey(status.publicKey);
    if (!room || !keyBytes) return;
    try {
      let subscription = await manager.getSubscription();
      if (!current()) return;
      if (subscription && !sameKey(subscription, keyBytes)) {
        await subscription.unsubscribe();
        if (!current()) return;
        subscription = null;
      }
      if (!subscription) {
        subscription = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });
      }
      if (!current()) return;
      await this._give(room, subscription, status.publicKey);
    } catch {
      // Not renewed: the computer keeps what it has, and the next start tries again.
    }
  }

  /**
   * Hand the browser's subscription to the computer. True when it went or
   * its numbered answer arrived. A stuck send has the same deadline as a
   * turn-off and cannot hold the operation queue for ever.
   */
  private async _give(room: string, subscription: PushSubscriptionLike, key: string): Promise<boolean> {
    // Numbered, so that its answer is known for the subscribe's.
    const ref = this._nextRef++;
    this._changeRef = ref;
    this._tapRefs.add(ref);
    const confirmed = this._waitForSubscribe(ref);
    const answer = confirmed.then((status) => ({ kind: 'answer' as const, status }));
    const sending = (async (): Promise<boolean> => {
      try {
        return await this._loader.sendInner(room, {
          t: 'pushSubscribe',
          ref,
          subscription: subscription.toJSON(),
          vapidPublicKey: key,
        });
      } catch {
        return false;
      }
    })();
    const first = await Promise.race([
      answer,
      sending.then((sent) => ({ kind: 'sent' as const, sent })),
    ]);
    if (first.kind === 'answer') return first.status !== undefined;
    // The send settled, so the operation does not need the answer's timer.
    // The ref stays in _tapRefs: the answer still updates the shown status.
    this._subscribeWaits.get(ref)?.(undefined);
    return first.sent;
  }

  /** Run a step in the queue — skipped when its run is over by the time it starts. */
  private _enqueue(task: () => Promise<void>): Promise<void> {
    const run = this._run;
    const work = this._chain.then(() => (run === this._run ? task() : undefined));
    this._chain = work.catch(() => undefined);
    return work.catch(() => undefined);
  }

  private _update(): void {
    if (!this._running) return;
    const next = this._derive();
    if (sameView(next, this._view)) return;
    this._view = next;
    for (const listener of [...this._listeners]) listener();
  }

  private _derive(): PushView {
    const support = this._platform.support();
    if (support !== 'available') return { kind: support };
    if (this._platform.permission() === 'denied') return { kind: 'blocked' };
    if (this._busy) return { kind: 'busy' };
    if (this._managerState === 'failed') {
      return {
        kind: 'unavailable',
        message: 'This browser did not offer notifications to the page. Reload it to try again.',
      };
    }
    const status = this._status;
    if (!status || this._managerState === 'loading') return { kind: 'checking' };
    if (status.problem === 'unavailable' || !status.publicKey) {
      return { kind: 'unavailable', message: 'The computer cannot send notifications right now.' };
    }
    if (status.problem === 'unsupported-service') {
      return {
        kind: 'unavailable',
        message: "This browser's push service is not one Wingman sends to.",
      };
    }
    const message =
      this._message ??
      (status.problem === 'refused' ? 'The computer did not take this phone\u2019s subscription.' : undefined);
    const kind = status.subscribed ? 'on' : 'off';
    return message !== undefined ? { kind, message } : { kind };
  }
}

function decodeKey(key: string): Uint8Array | undefined {
  try {
    const bytes = base64UrlDecode(key);
    return bytes.length === 65 && bytes[0] === 0x04 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a subscription was made for this key. A browser that does not say is taken at its word. */
function sameKey(subscription: PushSubscriptionLike, key: Uint8Array): boolean {
  const existing = subscription.options?.applicationServerKey;
  if (!existing) return true;
  const bytes = new Uint8Array(existing);
  if (bytes.length !== key.length) return false;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== key[i]) return false;
  return true;
}

function errorName(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : undefined;
}

function sameView(a: PushView, b: PushView): boolean {
  return (
    a.kind === b.kind &&
    ('message' in a ? a.message : undefined) === ('message' in b ? b.message : undefined)
  );
}
