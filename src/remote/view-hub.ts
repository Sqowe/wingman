/**
 * ViewHub — the second window onto the session.
 *
 * Today the provider posts every `HostMessage` to the webview. The hub puts
 * one level in between: the same messages go to the webview as before, and —
 * **filtered** — to every phone that is connected.
 *
 * ## What a phone may see
 *
 * A paired phone is a narrow window by design (design doc §6.2, §10). It
 * reads the conversation, sends prompts, stops the agent and answers its
 * questions. It does not open files on the computer, open a diff, copy to the
 * computer's clipboard or change the model. The allow-list that says so lives
 * in `src/shared/remote-allow-list.ts`, and both ends use it.
 *
 * Everything that is not on the list is **dropped and logged** — not an
 * error: the lists are what make the narrowness enforceable rather than a
 * matter of trust.
 *
 * ## One phone, one state
 *
 * A phone is a state machine here, and the hub keeps its parts:
 *
 * - **the frames arrive one after another.** The counter of the frames the
 *   host expects must move in step with them, so the whole receive path of
 *   one phone — the handshake, the decryption, the dispatch — is serialised.
 *   Two frames that arrive together must not both read the same counter.
 * - **the phone is not live until it has greeted.** The handshake is not the
 *   greeting: the phone asks (`hello`), the host answers (`helloReply` and
 *   perhaps the UI bundle), and only then may the room be sent to it. A
 *   phone that has not greeted receives nothing for the room (§6.3).
 * - **the catch-up is one at a time.** The transcript, the events of the
 *   turn that is running and the questions that are still open have to
 *   arrive in that order, and the live traffic must not slip in between
 *   them.
 * - **every event is sent once.** The phone remembers the last event it has
 *   been sent, so that the events the catch-up gave it are not sent again.
 *
 * See `docs/design/remote-control.md` §6.2 and §6.3.
 */

import type { RpcEvent } from '../agent/transport';
import {
  eventForPhone,
  forPhone as phoneCopy,
  isAllowedFromPhone,
  phoneMessage,
  REMOTE_DEFAULT_TOOL_OUTPUT_LIMIT,
} from '../shared/remote-allow-list';
import {
  base64Decode,
  sizeOfJson,
  REMOTE_MAX_BATCH_MESSAGES as REMOTE_MAX_BATCH_MESSAGES_LIMIT,
  RELAY_MAX_FRAME_BYTES,
  type RemoteCrypto,
  type RemoteHostBatch,
  type RemoteInnerMessage,
  type RemotePushStatus,
} from '@sqowe/remote-protocol';
import type { HostMessage, UiDialogAnswerValue, UiDialogCancelMessage } from '../shared/messages';
import { CatchupBuffer, isInTranscript, transcriptIdentities } from './catchup-buffer';
import { WINGMAN_APP_NAME, wingmanQuestionCards } from './kit-options';
import {
  DeviceSession,
  type DeviceSessionOptions,
  type RemoteUiProvider,
  type DeviceStore,
} from '@sqowe/remote-protocol/host';

/**
 * How long the phone's events are collected before they are sent.
 *
 * About 50 ms: long enough that a burst of deltas becomes one frame, short
 * enough that the phone still feels live.
 */
export const REMOTE_BATCH_INTERVAL_MS = 50;

/**
 * The largest batch the host builds, in bytes of its JSON.
 *
 * This bound is **not** what keeps a frame inside the relay's 1 MiB cap
 * (§5.1, §15.3): the session does that. Every inner message whose JSON is
 * larger than a part — a batch, the transcript, the UI bundle — leaves in
 * parts of at most `REMOTE_PART_BYTES` (`remote-parts` of
 * `@sqowe/remote-protocol`), and each part is one frame well inside the cap.
 * A batch over this bound, or a single event that is larger than it, travels
 * in parts too.
 *
 * What this bound does is keep a batch from growing without end: the
 * events of a burst are collected into batches of about a frame each, and
 * a batch that would be larger is **split** between two messages — never
 * truncated: a truncated message is a corrupt one.
 */
export const REMOTE_MAX_BATCH_BYTES = RELAY_MAX_FRAME_BYTES - 4096;

/**
 * The most messages one batch may carry.
 *
 * The inner protocol's own parser refuses a batch with more (§6.2), so the
 * host never builds one: a batch that is too big is split.
 */
export const REMOTE_MAX_BATCH_MESSAGES = REMOTE_MAX_BATCH_MESSAGES_LIMIT;

/**
 * How long the notice of a revocation may take.
 *
 * The relay closes the phone's connection as soon as the new device list
 * arrives, and the notice is a courtesy: it may not hold the revocation
 * up for ever (§5.3).
 */
export const REMOTE_REVOKE_NOTICE_MS = 2_000;

/**
 * The most events a phone's queue holds while it is not live yet.
 *
 * The phone's catch-up gives it the events of the turn that is running from
 * the buffer; the queue is only what arrived in the meantime.
 */
export const REMOTE_MAX_PENDING_PER_PHONE = 500;

/**
 * The most bytes a phone's queue holds while it is not live yet.
 *
 * The count alone is not a bound: a single tool's output is megabytes, and
 * five hundred of them are half a gigabyte. The queue is bounded by size
 * as well, so that a phone that never asks for its catch-up cannot make
 * the extension host's memory grow without end.
 */
export const REMOTE_MAX_PENDING_BYTES_PER_PHONE = 8 * 1024 * 1024;

/**
 * The most messages a phone's waiting room holds.
 *
 * The messages that arrive while a phone is being caught up are kept until
 * the catch-up is done. The room is bounded, for the same reason the queue
 * is: a catch-up that never finishes must not hold the host's memory.
 */
export const REMOTE_MAX_DEFERRED_PER_PHONE = 200;

/** The most bytes a phone's waiting room holds. */
export const REMOTE_MAX_DEFERRED_BYTES_PER_PHONE = 4 * 1024 * 1024;

/**
 * How long a catch-up may take.
 *
 * A catch-up reads the transcript and sends the room: it is a round trip
 * to pi and a few frames to the phone. A catch-up that takes longer than
 * this is abandoned — the phone asks again, and the host is not left
 * waiting on a transcript that will never come.
 */
export const REMOTE_CATCHUP_TIMEOUT_MS = 30_000;

/**
 * The phones' side of the session.
 *
 * The ViewHub implements it; the provider knows only that something can take
 * a host message and a pi event. How narrow a phone's window is, and which
 * messages it may say at all, is the hub's business (§6.2).
 */
export interface PhoneChannel {
  /** Send one host message to the phones. */
  post(message: HostMessage): void;
  /**
   * One pi event happened — the phone's copy is batched and truncated.
   *
   * `skipDevice` is a phone the event is not sent to: pi's echo of that
   * phone's own prompt (§15.14).
   */
  agentEvent(event: RpcEvent, options?: { skipDevice?: string }): void;
  /** Send one host message to one phone — a reply to its own request. */
  postTo(deviceId: string, message: HostMessage): void;
  /**
   * Withdraw a question card from the phones.
   *
   * `reason` is why: the question was answered elsewhere, it timed out, or
   * the agent stopped (§7.3). `answer` is the answer that counts, when
   * another surface gave it — the card shows what it was.
   */
  withdrawDialog(
    id: string,
    exceptDevice?: string,
    reason?: UiDialogCancelMessage['reason'],
    answer?: UiDialogAnswerValue,
  ): void;
  /** The session was replaced — what the phones were shown is gone. */
  resetSession(): void;
}

/**
 * One phone's encrypted session with this window.
 *
 * The DeviceSession implements it; the hub knows only that a session can
 * take a frame and carry a message. The seam exists for the tests, which
 * play the phone without a socket.
 */
export interface PhoneSession {
  /** Whether the handshake has happened and the session can carry frames. */
  readonly established: boolean;
  /** A frame arrived from the relay for this phone. */
  onFrame(ct: string): Promise<void>;
  /** Send an inner message to the phone. */
  send(message: RemoteInnerMessage): Promise<boolean>;
  /**
   * The number of questions waiting may have changed: the phone's loader is
   * told, when it reads the number and the number is new.
   */
  questionsChanged(): Promise<boolean>;
  /** The session was replaced — the cards that waited for a greeting go. */
  reset(): void;
  /** Close the session. */
  close(reason: string): void;
}

/**
 * The host's half of the phone's channel — the webview provider's job.
 *
 * The provider is the only part of the extension that knows how to answer a
 * message from a phone, and the only part that knows the session's status,
 * its transcript and the questions that are still open. The hub asks it for
 * those; it does not ask the provider to know about phones.
 */
export interface RemoteHostBridge {
  /** The session's status — the messages the webview gets on `ready`. */
  catchupStatus(): HostMessage[];
  /** The transcript — the completed messages. Null when they cannot be read. */
  catchupMessages(): Promise<unknown[] | null>;
  /** The questions that are still open, as cards. */
  catchupDialogs(): HostMessage[];
  /** A message from a phone, already through the allow-list. */
  handleRemoteClientMessage(deviceId: string, raw: unknown): void;
  /** The hub was created — the provider posts to the phones through it. */
  setPhoneChannel(channel: PhoneChannel | undefined): void;
  /**
   * Hear the moments a push notification is about: a question was opened,
   * or a run finished (§9). Optional — a bridge without it sends none.
   */
  onPushMoment?(listener: (moment: PushMoment) => void): { dispose(): void };
  /**
   * How many questions pi is waiting on in this window. A phone's loader
   * shows the number for this computer while another app's UI is on screen
   * (docs/design/remote-kit-adoption.md §4). Optional — without it the
   * phones are not told.
   */
  waitingQuestions?(): number;
  /** Hear that the number of questions waiting may have changed. */
  onQuestionsChanged?(listener: () => void): { dispose(): void };
}

/** A moment a push notification may be sent for. */
export interface PushMoment {
  kind: 'question' | 'finished';
  /** When the question runs out, epoch ms — pi's timeout. */
  expiresAt?: number;
}

/** How the hub is set up. */
export interface ViewHubOptions {
  /** The platform's WebCrypto — the sessions' crypto. */
  crypto: RemoteCrypto;
  /** The room this window opened. */
  room: string;
  /**
   * The room's display name — the name of the window's active folder.
   *
   * Read at every greeting: the active folder can change while the window's
   * room lives on (§5.4).
   */
  roomName?: string | (() => string | undefined);
  /** The version of the extension that owns this hub. */
  version: string;
  /** The paired phones — the hub needs a phone's key to start a session. */
  devices: DeviceStore;
  /** Send a sealed frame to the relay, for one device. */
  send: (deviceId: string, ct: string) => boolean;
  /** The catch-up's pieces, and the phone's messages. */
  bridge: RemoteHostBridge;
  /** The phone page's UI. */
  ui?: RemoteUiProvider;
  /**
   * The session factory — injected by the tests, which play the phone
   * without a socket.
   */
  sessionFactory?: (options: DeviceSessionOptions) => PhoneSession;
  /**
   * How long a catch-up may take — {@link REMOTE_CATCHUP_TIMEOUT_MS} unless
   * the tests say otherwise.
   */
  catchupTimeoutMs?: number;
  /**
   * The phones' push messages — the window's push notifications answer them
   * (§9). Without it, a phone that asks is told push is unavailable.
   */
  push?: PhonePushHandler;
  /** Where the hub's own lines go — the extension's output channel. */
  log?: (line: string) => void;
}

/**
 * What a phone may ask of push — and how push stands for it afterwards.
 *
 * The hub carries the questions and the answers; what they mean is the
 * notifier's business (`PushNotifier` of `@sqowe/remote-protocol/host`).
 */
export interface PhonePushHandler {
  status(deviceId: string): Promise<RemotePushStatus>;
  subscribe(deviceId: string, subscription: unknown, vapidPublicKey: string): Promise<RemotePushStatus>;
  unsubscribe(deviceId: string, endpoint?: string): Promise<RemotePushStatus>;
}

/** What the hub knows about one phone. */
interface PhoneState {
  /** The session with the phone. */
  session: PhoneSession;
  /**
   * The frames of this phone, one after another.
   *
   * The counter of the frames the host expects must move in step with
   * them, so the whole receive path is serialised.
   */
  queue: Promise<unknown>;
  /**
   * The batches of this phone, one after another.
   *
   * The frames of a batch must leave in order, and a batch is only
   * forgotten once it has gone out.
   */
  flush: Promise<unknown>;
  /**
   * The last event that has been handed to a flush.
   *
   * The events are taken out of the queue when the flush **starts**, not
   * when it ends: a second flush that starts while the first is on its
   * way must not take the same events again.
   */
  reserved: number;
  /** Whether the phone has greeted the host and may be sent the room. */
  ready: boolean;
  /**
   * Whether the phone's page is on screen — from its greeting, and from
   * every change after it. A push is not sent while one is (§9).
   */
  visible: boolean;
  /**
   * Whether the phone has been revoked.
   *
   * A revoked phone may not send anything any more, and the room is not
   * fanned out to it — the notice is a courtesy, not the thing that stops
   * it (§5.3).
   */
  revoked: boolean;
  /**
   * The connection's epoch.
   *
   * A phone that starts a new handshake is a new connection: the key, the
   * counters and everything that was queued for the old one are gone. The
   * epoch is how the work that is under way knows that it belongs to a
   * connection that is over.
   */
  epoch: number;
  /**
   * The phone's state, as an incarnation.
   *
   * Every event that replaces the phone's state — a new handshake, a
   * replaced session, a catch-up that starts, a disconnect — moves it on.
   * The work that is under way carries the incarnation it was started
   * with, and it may not touch the phone's state any more when it does
   * not match: a batch that was on its way must not move the cursor of a
   * phone that has been caught up again in the meantime.
   */
  incarnation: number;
  /**
   * The catch-up that is under way.
   *
   * One catch-up at a time — and the token says **which** one: a catch-up
   * that belongs to an older connection must not clear the state of a
   * newer one.
   */
  catchup?: CatchupToken;
  /** The last event the phone has been sent. */
  cursor: number;
  /** The events waiting for the phone. */
  pending: Array<{ seq: number; message: HostMessage }>;
  /** The size of the waiting events, in bytes. */
  pendingBytes: number;
  /**
   * The host messages that arrived while the phone was being caught up.
   *
   * A status that changed in the middle of the catch-up would otherwise be
   * lost: the snapshot was taken before it, and the live path waits for the
   * catch-up to be done.
   */
  deferred: HostMessage[];
  /** The size of the waiting messages, in bytes. */
  deferredBytes: number;
}

/**
 * The catch-up that is under way.
 *
 * It belongs to a connection and to a session: a phone that handshakes
 * again, or a session that is replaced, makes the catch-up that is under
 * way stale — and the stale one must not send anything more, nor mark the
 * phone as live.
 */
interface CatchupToken {
  /** The connection the catch-up belongs to. */
  epoch: number;
  /** The session the catch-up belongs to. */
  generation: number;
  /** The phone's state the catch-up belongs to. */
  incarnation: number;
  /**
   * The last event the snapshot covers — set when the snapshot is taken.
   *
   * An event that is lost from the queue **before** the snapshot is taken
   * is not lost: the snapshot and the transcript that follows it cover it.
   * Only an event after the snapshot is one the phone would miss.
   */
  snapshot?: number;
  /**
   * Whether events were lost while the catch-up was under way.
   *
   * The queue of a phone that is being caught up is bounded, and an event
   * that does not fit is lost — the catch-up is then **not** whole, and
   * the phone must not be taken for live: it would miss a part of the
   * conversation and never be given it again (§6.3).
   */
  overflowed?: boolean;
  /**
   * The question cards the phone was sent, or had withdrawn, live **after**
   * its transcript was queued — set when the transcript is.
   *
   * The open questions are a snapshot, sent one card at a time. A card of
   * the snapshot that is one of these is not sent: it was shown already,
   * after the transcript, so the transcript did not wipe it — or it was
   * withdrawn, and a card that arrives after its withdrawal could still be
   * answered (§7.3). A card shown **before** the transcript is not one of
   * these: the transcript replaces what the phone shows, and the snapshot
   * gives the card back.
   */
  dialogs?: Set<string>;
}

/**
 * The phones' side of the session.
 *
 * One hub per window. It owns the sessions with the phones, the catch-up
 * buffer and the batches.
 */
export class ViewHub {
  private readonly _options: ViewHubOptions;
  /** The phones, by device id. */
  private readonly _phones = new Map<string, PhoneState>();
  /**
   * Push work of each device, one message after another across session
   * replacements. A slow subscribe of an old session must not finish after
   * a newer turn-off of a new one. Only the answer belongs to a session;
   * the accepted store operation belongs to the device.
   */
  private readonly _pushQueues = new Map<string, Promise<void>>();
  /** The sessions being made — one per phone, even when two frames arrive at once. */
  private readonly _creating = new Map<string, Promise<PhoneState | undefined>>();
  /**
   * Each device's lifecycle — moved on when its connection ends.
   *
   * A disconnect or a revocation can come while the device's session is
   * still being made, before there is a state to forget. The session made
   * for the connection that ended must not be put into the hub afterwards:
   * it would bring a connection that is known to be gone back to life.
   */
  private readonly _lifecycles = new Map<string, number>();
  /** The events of the turn that is running. */
  private readonly _buffer = new CatchupBuffer();
  /** The timer that flushes the batches. */
  private _timer?: ReturnType<typeof setTimeout>;
  /** The number of the events the hub has seen — the phones' cursor is one of these. */
  private _seq = 0;
  /** The cap on a tool's output in the phone's copy. */
  private _toolOutputLimit = REMOTE_DEFAULT_TOOL_OUTPUT_LIMIT;
  /**
   * The session's generation.
   *
   * The session can be replaced while a catch-up is under way — the user
   * switched to another session, or Remote Control was stopped. What the
   * catch-up would send — the old transcript, the old questions — belongs
   * to the old session and must not reach a phone that is now in the new
   * one. The generation is how the catch-up knows that the world moved on.
   */
  private _generation = 0;
  /**
   * Whether the hub is gone.
   *
   * The window is closing, or Remote Control was stopped: a session that
   * is being made must not be put into the hub afterwards (§6.1).
   */
  private _disposed = false;
  /**
   * The message types the phones were not sent, already said in the log.
   *
   * The panel's own messages — the slash commands, the instruction files —
   * are posted often, and a line for every one of them would bury the
   * lines that matter.
   */
  private readonly _droppedTypes = new Set<string>();
  /** How to stop hearing that the number of questions waiting changed. */
  private readonly _questionsListener?: { dispose(): void };

  constructor(options: ViewHubOptions) {
    this._options = options;
    // The phones' loaders show how many questions wait here; the sessions
    // decide when a phone is told, the hub only says that it may have
    // changed.
    this._questionsListener = options.bridge.onQuestionsChanged?.(() => this._questionsChanged());
  }

  /** How many phones have a session with this window. */
  public get sessionCount(): number {
    return this._phones.size;
  }

  /**
   * Whether a phone has the page on screen now — one that is connected,
   * paired and not being revoked. A push is not sent then (§9).
   */
  public get anyPhoneVisible(): boolean {
    for (const state of this._phones.values()) {
      if (state.visible && !state.revoked && state.session.established) return true;
    }
    return false;
  }

  /** The cap on a tool's output in the phone's copy. */
  public set toolOutputLimit(limit: number) {
    this._toolOutputLimit = limit;
  }

  /** The cap on a tool's output in the phone's copy. */
  public get toolOutputLimit(): number {
    return this._toolOutputLimit;
  }

  /**
   * Send one host message to the phones.
   *
   * The webview's copy is not this hub's business: the provider posts to
   * the webview and to the hub, and the hub never posts back.
   *
   * A phone that has not been caught up is sent **nothing** for the room
   * (§6.3) — except a question card: a phone that is waiting for an answer
   * must see the question, whether it has opened the room or not.
   */
  public post(message: HostMessage): void {
    // The agent went away: the turn that was running is over, and its
    // events must not be given to a phone that joins now — they would show
    // an answer that never ends (§6.3).
    if (message.type === 'agentStatus' && !message.running) this._buffer.clear();
    const forThePhone = phoneCopy(message, this._toolOutputLimit);
    if (!forThePhone) {
      if (!this._droppedTypes.has(message.type)) {
        this._droppedTypes.add(message.type);
        this._log(`messages of this type are not sent to the phones: ${message.type}`);
      }
      return;
    }
    // A **question card** is shown whatever the phone has done: the
    // developer must see what the agent is waiting for (§6.3). So is the
    // **withdrawal** of one: a card that was answered elsewhere must not
    // be shown later (§7.3) — and only the session itself knows which
    // cards are waiting for its greeting.
    const isDialog = message.type === 'uiDialog' || message.type === 'uiDialogCancel';
    for (const state of this._phones.values()) {
      if (!state.session.established) continue;
      // A phone that has been revoked is given nothing of the room any
      // more (§5.3).
      if (state.revoked) continue;
      if (!state.ready) {
        if (isDialog) {
          this._sendLive(state, forThePhone);
          // A catch-up that is under way must not send this card again, or
          // send it after its withdrawal.
          const id = dialogIdOf(forThePhone);
          if (id !== undefined) state.catchup?.dialogs?.add(id);
          continue;
        }
        // A phone that is **being caught up** keeps what arrives meanwhile:
        // the snapshot it is being given was taken before it. A phone that
        // has not asked for the room is given nothing — its catch-up will
        // give it everything.
        if (state.catchup) this._defer(state, forThePhone);
        continue;
      }
      this._sendLive(state, forThePhone);
    }
  }

  /**
   * One pi event happened.
   *
   * The event goes into the catch-up buffer — a phone that joins now needs
   * it — and into the queue of every phone.
   */
  public agentEvent(event: RpcEvent, options: { skipDevice?: string } = {}): void {
    const seq = ++this._seq;
    this._buffer.accept(event as Record<string, unknown>);
    const copy = eventForPhone(event as Record<string, unknown>, this._toolOutputLimit);
    // An event the phone is not given at all — an extension's own record,
    // say — is in the buffer's hands only.
    if (!copy) return;
    const message: HostMessage = { type: 'agentEvent', event: copy };
    for (const [deviceId, state] of this._phones) {
      // pi's echo of a phone's own prompt is not sent back to it: the phone
      // shows its prompt the moment it sends it (§15.14). The buffer keeps
      // it all the same — a phone that joins later is given it.
      if (deviceId === options.skipDevice) continue;
      // Only a phone that is live, or being caught up, is queued for: a
      // phone that has not opened the room is given everything by its
      // catch-up, and a queue that fills while it waits would only lose
      // events the moment the catch-up began (§6.3).
      if (state.revoked) continue;
      if (!state.ready && !state.catchup) continue;
      this._queue(state, seq, message);
    }
  }

  /**
   * The session was replaced: what the phones were shown is gone.
   *
   * The buffer goes with it — the events of the old session must not be
   * given to a phone that opens the new one.
   *
   * The phones are **told**: the session's reset goes out to every phone
   * that has a session, so that a phone that was live knows that it has
   * to ask for the catch-up again. Without that, a phone would go on
   * showing the old transcript while the room is held back from it.
   */
  public resetSession(): void {
    // The generation moves on: a catch-up that is under way belongs to
    // the old session, and must not go on sending it.
    this._generation += 1;
    this._buffer.clear();
    for (const state of this._phones.values()) {
      // The cards that waited for the greeting go with the session: they
      // belong to the conversation that is replaced (§7.4).
      state.session.reset();
      if (state.session.established) {
        this._sendLive(state, { type: 'sessionReset' });
      }
      state.pending = [];
      state.pendingBytes = 0;
      state.deferred = [];
      state.deferredBytes = 0;
      state.cursor = this._seq;
      state.reserved = this._seq;
      // The work that was under way for the old session is fenced.
      state.incarnation += 1;
      // The phone has to be caught up again: what it was shown belongs to
      // the session that is gone.
      state.ready = false;
    }
  }

  /**
   * A frame arrived from the relay for one device.
   *
   * The session is made on the first frame: a phone that is not paired has
   * no key, and without one the handshake cannot be answered.
   */
  public async onFrame(deviceId: string, ct: string): Promise<void> {
    if (this._disposed) return;
    const state = await this._phoneState(deviceId);
    if (!state) return;
    // The frames of one phone are handled **one after another**: the
    // counter of the frames the host expects must move in step with them,
    // and two frames that arrive together must not both read it.
    state.queue = state.queue
      .then(() => state.session.onFrame(ct))
      .catch((err) => {
        this._log(`a frame from ${deviceId} could not be handled: ${String(err)}`);
      });
    await state.queue;
  }

  /**
   * Fill a phone in with the room it has opened.
   *
   * The order is the design's (§6.3): the session's status, the
   * transcript, the events of the turn that is running, and the questions
   * that are still open. The live traffic waits for it: the phone is not
   * live until the catch-up is done, and the events it has just been given
   * are not sent again.
   */
  public async catchup(deviceId: string): Promise<void> {
    // The generation is taken **now**, before anything is waited for: a
    // catch-up that belongs to a session that is replaced must not go on,
    // not even to read the transcript of a session that is gone.
    const generation = this._generation;
    const state = await this._phoneState(deviceId);
    if (!state) return;
    // A revoked phone is given nothing of the room, not even while the
    // notice of its revocation is on its way (§5.3).
    if (state.revoked) {
      this._log(`a revoked phone asked for the room: ${deviceId}`);
      return;
    }
    // One catch-up at a time — but a catch-up that belongs to a connection
    // or a session that is gone does not **block** the one that is needed
    // now: it is stale, and the phone is waiting (§6.3).
    if (state.catchup && !this._stale(state, state.catchup)) return;
    // The token names the connection, the session and the phone's state
    // this catch-up belongs to: a phone that handshakes again, a session
    // that is replaced, or a phone that is caught up again in the
    // meantime, makes it stale.
    const token: CatchupToken = {
      epoch: state.epoch,
      generation,
      incarnation: state.incarnation,
    };
    state.catchup = token;
    // The phone is **not live** while it is being caught up: the live
    // traffic waits for the catch-up, so that the phone does not get the
    // room's events twice — once from the catch-up and once from the live
    // stream (§6.3). The work that was under way for the live stream is
    // fenced: it belongs to the state that is being replaced.
    state.incarnation += 1;
    token.incarnation = state.incarnation;
    state.ready = false;
    // What the phone was owed goes: the snapshot covers it. The events that
    // arrive from now on are kept, and only those after the snapshot count.
    state.pending = [];
    state.pendingBytes = 0;
    // So do the messages an earlier catch-up kept and never delivered: the
    // status this catch-up sends is read now, and a message kept before it
    // is older than it. Delivered after the new status, an old one would be
    // the last word — a run that has ended shown as running (§6.3).
    state.deferred = [];
    state.deferredBytes = 0;
    const deadline = Date.now() + (this._options.catchupTimeoutMs ?? REMOTE_CATCHUP_TIMEOUT_MS);
    try {
      for (const status of this._options.bridge.catchupStatus()) {
        if (this._stale(state, token)) return;
        if (this._expired(deadline)) {
          this._log('the catch-up ran out of time — the phone is not filled in');
          return;
        }
        if (!await this._inTime(state, this._send(state, status), deadline)) return;
      }
      if (this._stale(state, token)) return;

      // The buffer's snapshot is taken **before** the transcript is read.
      //
      // The order matters, and it is the whole of the consistency: the
      // transcript is a round trip to pi, and a message that is finished
      // while that round trip is in the air is in neither the transcript
      // that was read nor the buffer — the buffer drops a message's events
      // as soon as the message is in the transcript. Reading the
      // transcript first would lose that message for good: the phone
      // would never be told about it.
      //
      // So the snapshot comes first: everything that is in the buffer when
      // the snapshot is taken is either in the transcript that follows or
      // in the snapshot — never in neither.
      const snapshot = this._buffer.snapshot();
      // The cursor is taken with the snapshot, in the same breath: the
      // events that arrive from here on are the live ones.
      const cursor = this._seq;
      token.snapshot = cursor;

      // A transcript that could not be read is **not** an empty one: the
      // catch-up fails, and the phone stays where it is — a phone that went
      // live without its history would never be given it again.
      const messages = await this._readTranscript(deadline);
      if (this._stale(state, token)) return;
      if (messages === null) {
        this._log('the transcript could not be read — the phone is not filled in');
        return;
      }
      // From here on, a card shown or withdrawn live reaches the phone after
      // the transcript: the session's sends leave in the order they were
      // queued, and the transcript is queued in this same step.
      token.dialogs = new Set();
      if (!await this._inTime(state, this._send(state, { type: 'sessionMessages', messages }), deadline)) return;
      if (this._stale(state, token)) return;
      if (this._expired(deadline)) {
        this._log('the catch-up ran out of time — the phone is not filled in');
        return;
      }

      // The events of a message the transcript already holds are **not**
      // given to the phone: the transcript's version is the complete one,
      // and the phone would show the message twice. The two are told apart
      // by the identity the events carry — the assistant message by its
      // timestamp, the tool run by its tool call id.
      const identities = transcriptIdentities(messages);
      const batch: HostMessage[] = [];
      for (const entry of snapshot) {
        if (isInTranscript(entry, identities)) continue;
        const copy = eventForPhone(entry.event, this._toolOutputLimit);
        if (copy) batch.push({ type: 'agentEvent', event: copy });
      }
      if (batch.length > 0) {
        for (const chunk of splitBySize(batch)) {
          if (this._stale(state, token)) return;
          if (this._expired(deadline)) {
            this._log('the catch-up ran out of time — the phone is not filled in');
            return;
          }
          if (!await this._inTime(state, this._sendBatch(state, chunk), deadline)) return;
        }
      }

      for (const dialog of this._options.bridge.catchupDialogs()) {
        if (this._stale(state, token)) return;
        if (this._expired(deadline)) {
          this._log('the catch-up ran out of time — the phone is not filled in');
          return;
        }
        // A card shown or withdrawn live since the transcript is not sent
        // again — checked right before the card is queued, with no wait in
        // between.
        const id = dialogIdOf(dialog);
        if (id !== undefined && token.dialogs?.has(id)) continue;
        if (!await this._inTime(state, this._send(state, dialog), deadline)) return;
      }
      if (this._stale(state, token)) return;

      // The phone is live from now on — and the events it has just been
      // given are not sent again. The cursor never moves backwards: a
      // phone that was live has been sent some of them already.
      state.cursor = Math.max(state.cursor, cursor);
      // The events the catch-up covered leave the queue: they will never
      // be sent, and they must not count against the queue's bounds.
      state.pending = state.pending.filter((entry) => entry.seq > state.cursor);
      state.pendingBytes = state.pending.reduce(
        (sum, entry) => sum + byteSizeOf(entry.message),
        0,
      );
      state.reserved = Math.max(state.reserved, state.cursor);

      // What arrived while the phone was being caught up goes out now: the
      // live traffic waits for it, so the phone sees the room in the order
      // it happened. The queue is drained **until it is empty**: a message
      // that arrives while the others are on their way waits for the next
      // round, and the phone must not be taken for live with it still in
      // the queue.
      while (state.deferred.length > 0) {
        const deferred = state.deferred;
        state.deferred = [];
        state.deferredBytes = 0;
        for (const message of deferred) {
          if (this._stale(state, token)) return;
          if (this._expired(deadline)) {
            this._log('the catch-up ran out of time — the phone is not filled in');
            this._notLive(state);
            return;
          }
          const sent = await this._inTime(
            state,
            this._deliver(state, { t: 'hostMessage', message }),
            deadline,
          );
          if (!sent) {
            this._log('a message could not be sent to a phone — it must be caught up again');
            if (state.catchup === token) this._notLive(state);
            return;
          }
        }
      }
      if (this._stale(state, token)) return;

      // The events that were lost while the catch-up was under way: the
      // phone is missing a part of the conversation, and it must not be
      // taken for live (§6.3).
      if (token.overflowed) {
        this._log('events were lost while the phone was being caught up — it must be caught up again');
        this._notLive(state);
        return;
      }
      if (this._stale(state, token)) return;

      // The phone is live from now on.
      state.ready = true;

      // The events that arrived while the catch-up was under way go out
      // now: the batch timer may have fired while the phone was not live
      // yet, and it is not re-armed by itself.
      this._scheduleFlush(state);
    } finally {
      // Only the catch-up that is under way may end it: an older one must
      // not clear the state of a newer one.
      if (state.catchup === token) {
        state.catchup = undefined;
        // A catch-up that did not take the phone live leaves nothing behind:
        // what it kept is never sent now, and must not hold memory until the
        // phone asks again.
        if (!state.ready) {
          state.deferred = [];
          state.deferredBytes = 0;
        }
      }
    }
  }

  /**
   * Tell a phone that it has been revoked.
   *
   * The phone is **suspended at once**: it may not send anything any
   * more, and the room is not fanned out to it — the notice is a courtesy,
   * not the thing that stops it (§5.3).
   *
   * The message goes out **before** the new device list is announced: the
   * relay closes the phone's connection the moment the list arrives, and
   * delivers what was sent before it first (§5.3).
   */
  public async revoke(deviceId: string): Promise<void> {
    // A session that is still being made for the device is not put into
    // the hub: the phone is revoked.
    this._endLifecycle(deviceId);
    const state = this._phones.get(deviceId);
    if (!state) return;
    // The phone is suspended: the work that was under way is fenced, and
    // nothing of the room goes to it any more.
    state.revoked = true;
    state.ready = false;
    state.incarnation += 1;
    state.pending = [];
    state.pendingBytes = 0;
    state.deferred = [];
    state.deferredBytes = 0;
    // The notice is best effort, and it does not wait for ever: the relay
    // closes the phone's connection anyway. A notice that fails is a notice
    // that did not go — the revocation goes on all the same.
    const notice = state.session.send({ t: 'deviceRevoked' }).catch((err: unknown) => {
      this._log(`the notice of the revocation could not be sent: ${String(err)}`);
      return false;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, REMOTE_REVOKE_NOTICE_MS);
      timer.unref?.();
    });
    try {
      await Promise.race([notice, expiry]);
    } finally {
      if (timer) clearTimeout(timer);
      state.session.close('the phone was revoked');
      // The phone's entry may have changed while the notice was on its way:
      // the session ended by itself and a new one was made for the device.
      // Only the state this revocation suspended is forgotten — a newer one
      // is not dropped from under its own session.
      if (this._phones.get(deviceId) === state) this._phones.delete(deviceId);
    }
  }

  /**
   * Withdraw a question card from the phones.
   *
   * The first answer wins (§7.2): the surface that did not answer has its
   * card withdrawn, so that it cannot be answered a second time. The phone
   * that **did** answer is left alone — `exceptDevice` names it. `answer`
   * is the answer that counts, for the note the card leaves.
   */
  public withdrawDialog(
    id: string,
    exceptDevice?: string,
    reason: UiDialogCancelMessage['reason'] = 'answeredElsewhere',
    answer?: UiDialogAnswerValue,
  ): void {
    const message: HostMessage = { type: 'uiDialogCancel', id, reason, ...(answer ? { answer } : {}) };
    for (const [device, state] of this._phones) {
      // A catch-up that is under way must not show the card after it was
      // withdrawn (§7.3) — the phone that answered it included.
      state.catchup?.dialogs?.add(id);
      if (device === exceptDevice) continue;
      if (!state.session.established) continue;
      void this._deliver(state, { t: 'hostMessage', message });
    }
  }

  /**
   * A phone has gone: its session is closed and its state is forgotten.
   *
   * The relay says a phone has left the room: the connection is gone, and
   * the host must not go on encrypting room traffic for a device that is
   * not there any more. The phone's state goes with it — the events it was
   * owed, the questions it was shown, and the catch-up that was under way.
   */
  public disconnect(deviceId: string, reason = 'the phone left the room'): void {
    // A session that is still being made for this connection is not put
    // into the hub: the connection is gone.
    this._endLifecycle(deviceId);
    const state = this._phones.get(deviceId);
    if (!state) return;
    this._log(`the phone ${deviceId} is gone: ${reason}`);
    // The catch-up that was under way belongs to a phone that is not there.
    state.ready = false;
    state.epoch += 1;
    state.incarnation += 1;
    state.pending = [];
    state.pendingBytes = 0;
    state.deferred = [];
    state.deferredBytes = 0;
    state.cursor = 0;
    state.reserved = 0;
    state.session.close(reason);
    this._phones.delete(deviceId);
  }

  /**
   * Every phone has gone: the relay connection dropped.
   *
   * The relay closes the phones' connections with the host's, and says
   * nothing more: there is no `deviceLeft` for a connection that is gone.
   * The phones start new sessions when the room is back (§5.4).
   */
  public disconnectAll(reason: string): void {
    // The phones whose sessions are still being made have gone as well.
    const devices = new Set([...this._phones.keys(), ...this._creating.keys()]);
    for (const deviceId of devices) this.disconnect(deviceId, reason);
  }

  /**
   * Send one host message to one phone — a reply to its own request.
   *
   * A reply is the phone's own business: the other phones and the panel
   * are not told that a prompt they did not send was refused. It is sent
   * whether the phone has opened the room or not (§6.3), and a reply that
   * does not arrive is not a reason to catch the phone up again — it is
   * not part of the room.
   */
  public postTo(deviceId: string, message: HostMessage): void {
    const state = this._phones.get(deviceId);
    if (!state || state.revoked || !state.session.established) return;
    const forThePhone = phoneCopy(message, this._toolOutputLimit);
    if (!forThePhone) return;
    void this._deliver(state, { t: 'hostMessage', message: forThePhone });
  }

  /** Forget everything — the window is closing, or Remote Control stopped. */
  public dispose(): void {
    this._clearTimer();
    // The generation moves on: a catch-up that is under way must not go on
    // sending a room that is gone.
    this._generation += 1;
    this._disposed = true;
    this._questionsListener?.dispose();
    this._buffer.clear();
    for (const state of this._phones.values()) {
      state.session.close('Remote Control stopped');
    }
    this._phones.clear();
    // A session that is being made right now must not be put into the hub
    // afterwards: the window is gone.
    this._creating.clear();
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /**
   * The number of questions waiting may have changed: every phone's session
   * is told, and sends the number if its phone reads it and it is new. A
   * revoked phone is given nothing of the room any more (§5.3).
   */
  private _questionsChanged(): void {
    if (this._disposed) return;
    for (const [deviceId, state] of this._phones) {
      if (state.revoked || !state.session.established) continue;
      state.session.questionsChanged().catch((err: unknown) => {
        this._log(`the number of waiting questions was not sent to ${deviceId}: ${String(err)}`);
      });
    }
  }

  /** The state of one phone — made once, however many frames arrive at once. */
  private async _phoneState(deviceId: string): Promise<PhoneState | undefined> {
    const existing = this._phones.get(deviceId);
    if (existing) return existing;
    const creating = this._creating.get(deviceId);
    if (creating) return creating;

    // The lifecycle is taken **now**: a disconnect or a revocation while
    // the key is read ends the connection this session would be made for.
    const lifecycle = this._lifecycles.get(deviceId) ?? 0;
    const creation = (async (): Promise<PhoneState | undefined> => {
      const key = await this._deviceKey(deviceId);
      if (!key) {
        this._log(`a frame arrived for a phone that is not paired: ${deviceId}`);
        return undefined;
      }
      if (this._disposed) return undefined;
      // Nothing is awaited from here to the hub's map: this one check is
      // enough for the session not to outlive its connection.
      if ((this._lifecycles.get(deviceId) ?? 0) !== lifecycle) {
        this._log(`the connection of ${deviceId} ended while its session was being made`);
        return undefined;
      }
      const bridge = this._options.bridge;
      const waitingQuestions = bridge.waitingQuestions
        ? (): number => bridge.waitingQuestions?.() ?? 0
        : undefined;
      const session = (this._options.sessionFactory ?? ((o) => new DeviceSession(o)))({
        crypto: this._options.crypto,
        deviceId,
        deviceKey: key,
        room: this._options.room,
        ...(this._options.roomName !== undefined ? { roomName: this._options.roomName } : {}),
        version: this._options.version,
        // Wingman's part of the session: its name in the phone's notices,
        // and which of its messages are question cards.
        appName: WINGMAN_APP_NAME,
        questionCards: wingmanQuestionCards,
        // How many questions wait here, for the phone's loader
        // (docs/design/remote-kit-adoption.md §4) — when the provider can say.
        ...(waitingQuestions ? { waitingQuestions } : {}),
        send: (sealed) => this._options.send(deviceId, sealed),
        ...(this._options.ui ? { ui: this._options.ui } : {}),
        events: {
          // A session speaks only for its own state: a message from one that
          // has been replaced is not the newer session's, and a request for
          // the room from it must not make a session of its own.
          onMessage: (message) => {
            if (this._phones.get(deviceId)?.session !== session) return;
            this._onInnerMessage(deviceId, message);
          },
          onCatchup: async () => {
            if (this._phones.get(deviceId)?.session !== session) return;
            await this.catchup(deviceId);
          },
          // The phone started a new handshake: it is a new connection, and
          // everything the old one had is gone — the greeting, the room,
          // the events the phone had been sent (§5.3).
          onHandshake: () => {
            const state = this._phones.get(deviceId);
            // Only this session's own state: a session that has been
            // replaced must not reset the one that replaced it.
            if (!state || state.session !== session) return;
            // A new handshake is a **new connection**: the epoch moves on,
            // and everything that was under way for the old one — the
            // catch-up, the batch on its way — belongs to it and not to
            // this one (§5.3).
            state.epoch += 1;
            state.incarnation += 1;
            state.ready = false;
            // The new connection says whether it is on screen when it greets.
            state.visible = false;
            state.cursor = 0;
            state.reserved = 0;
            state.pending = [];
            state.pendingBytes = 0;
            state.deferred = [];
            state.deferredBytes = 0;
          },
          onVisibility: (visible) => {
            const state = this._phones.get(deviceId);
            if (!state || state.session !== session) return;
            state.visible = visible;
          },
          // The phone's push messages: answered with how push stands for it
          // now, to this phone alone (§9).
          onPushQuery: (ref) => {
            void this._answerPush(deviceId, session, ref, (push) => push.status(deviceId));
          },
          onPushSubscribe: (subscription, vapidPublicKey, ref) => {
            void this._answerPush(deviceId, session, ref, (push) =>
              push.subscribe(deviceId, subscription, vapidPublicKey),
            );
          },
          onPushUnsubscribe: (endpoint, ref) => {
            void this._answerPush(deviceId, session, ref, (push) =>
              push.unsubscribe(deviceId, endpoint),
            );
          },
          onClosed: (reason) => {
            this._log(`the session with ${deviceId} ended: ${reason}`);
            // Only this session's own state is forgotten: a session that
            // ends after it was replaced must not take the newer one with
            // it.
            if (this._phones.get(deviceId)?.session === session) this._phones.delete(deviceId);
          },
        },
        log: (line) => this._options.log?.(line),
      });
      const state: PhoneState = {
        session,
        queue: Promise.resolve(),
        flush: Promise.resolve(),
        reserved: 0,
        ready: false,
        visible: false,
        revoked: false,
        epoch: 0,
        incarnation: 0,
        cursor: 0,
        pending: [],
        pendingBytes: 0,
        deferred: [],
        deferredBytes: 0,
      };
      // The window may have gone while the session was being made: the
      // session is closed and forgotten, not put into the hub.
      if (this._disposed) {
        session.close('Remote Control stopped');
        return undefined;
      }
      this._phones.set(deviceId, state);
      return state;
    })();

    this._creating.set(deviceId, creation);
    try {
      return await creation;
    } finally {
      // Only this creation's own entry: one that was abandoned must not
      // take a newer one with it.
      if (this._creating.get(deviceId) === creation) this._creating.delete(deviceId);
    }
  }

  /**
   * The device's connection has ended — a disconnect or a revocation.
   *
   * The session that is being made for it is abandoned, and the frames
   * that come next — a new connection's — do not wait for it: they make a
   * session of their own.
   */
  private _endLifecycle(deviceId: string): void {
    this._lifecycles.set(deviceId, (this._lifecycles.get(deviceId) ?? 0) + 1);
    this._creating.delete(deviceId);
  }

  /**
   * Hand one inner message to a phone's session.
   *
   * Every message the hub sends goes through here — the room, the replies,
   * the withdrawals, the resets — so a revoked phone is given **none** of
   * them, whatever path they come by (§5.3). The notice of the revocation
   * is the one message that does not come this way.
   *
   * A send that rejects is a send that did not go: the caller is told
   * `false`, never an exception.
   */
  private _deliver(state: PhoneState, message: RemoteInnerMessage): Promise<boolean> {
    if (state.revoked) return Promise.resolve(false);
    return state.session.send(message).catch((err: unknown) => {
      this._log(`a message to a phone could not be sent: ${String(err)}`);
      return false;
    });
  }

  /** Send one host message to a phone, as it may go. */
  private async _send(state: PhoneState, message: HostMessage): Promise<boolean> {
    const forThePhone = phoneCopy(message, this._toolOutputLimit);
    if (!forThePhone) return true;
    return this._deliver(state, { t: 'hostMessage', message: forThePhone });
  }

  /** Send a batch of host messages to a phone. */
  private async _sendBatch(state: PhoneState, messages: HostMessage[]): Promise<boolean> {
    const batch: RemoteHostBatch = { t: 'hostBatch', messages };
    return this._deliver(state, batch);
  }

  /**
   * Wait for one of the catch-up's sends, in the time the catch-up has left.
   *
   * The bound is on the **whole** catch-up, the sends included: a send that
   * never finishes would hold the catch-up — and every catch-up after it —
   * for ever (§6.3). A send that is still under way when the time is up has
   * stalled the session: its sends leave one after another, so the ones
   * after it would wait as well. The session is closed, and the phone
   * starts a new one.
   */
  private async _inTime(state: PhoneState, send: Promise<boolean>, deadline: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<'expired'>((resolve) => {
      timer = setTimeout(() => resolve('expired'), Math.max(0, deadline - Date.now()));
      timer.unref?.();
    });
    try {
      const result = await Promise.race([send, expiry]);
      if (result !== 'expired') return result;
      this._log('a message of the catch-up did not leave in time — the session is closed');
      state.session.close('a message to the phone did not leave in time');
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** A message from the phone, inside the encrypted channel. */
  private _onInnerMessage(deviceId: string, message: RemoteInnerMessage): void {
    if (message.t !== 'clientMessage') return;
    const state = this._phones.get(deviceId);
    // A phone that has been revoked may not send anything: the notice is
    // a courtesy, and the phone is already on its way out (§5.3).
    if (!state || state.revoked) {
      this._log(`a message from the phone ${deviceId} was dropped`);
      return;
    }
    const raw = message.message;
    if (!raw || typeof raw !== 'object') {
      this._log('the phone sent something that is not a message');
      return;
    }
    const type = (raw as Record<string, unknown>)['type'];
    if (typeof type !== 'string') {
      this._log('the phone sent a message with no type');
      return;
    }
    if (!isAllowedFromPhone(type)) {
      this._log(`the phone sent a message that is not allowed: ${type}`);
      return;
    }
    // The message is **checked** and rebuilt: a phone is not the computer,
    // and what it sends is not trusted field by field (§10). The extra
    // fields it may have added are not passed on, and a malformed payload
    // is dropped rather than forwarded.
    const checked = phoneMessage(type, raw as Record<string, unknown>);
    if (!checked) {
      this._log(`the phone sent a malformed message: ${type}`);
      return;
    }
    this._options.bridge.handleRemoteClientMessage(deviceId, checked);
  }

  /**
   * Answer a phone's push message with how push stands for it.
   *
   * Work accepted from the current session runs in the device's queue,
   * which survives a reconnect and orders its store mutations. Only the
   * session that asked is answered, and only while it is still current and
   * not revoked: an answer is the phone's own business, like its prompt's.
   */
  private async _answerPush(
    deviceId: string,
    session: PhoneSession,
    ref: number | undefined,
    ask: (push: PhonePushHandler) => Promise<RemotePushStatus>,
  ): Promise<void> {
    const current = (): PhoneState | undefined => {
      const state = this._phones.get(deviceId);
      return state && state.session === session && !state.revoked ? state : undefined;
    };
    if (!current()) return;
    const answer = async (): Promise<void> => {
      const push = this._options.push;
      let status: RemotePushStatus;
      try {
        status = push ? await ask(push) : { t: 'pushStatus', subscribed: false, problem: 'unavailable' };
      } catch (err) {
        this._log(`a push message of the phone ${deviceId} could not be answered: ${String(err)}`);
        status = { t: 'pushStatus', subscribed: false, problem: 'unavailable' };
      }
      const state = current();
      if (!state || this._disposed) return;
      // The request's own number goes back with its answer: the phone
      // matches the answer to the request by it.
      await this._deliver(state, ref !== undefined ? { ...status, ref } : status);
    };
    // Whatever happens to one answer — its delivery included — is this
    // queue's to log: the next message is answered all the same, and the
    // callers (which do not wait) see no rejection.
    const safely = (): Promise<void> =>
      answer().catch((err: unknown) => {
        this._log(`a push answer to the phone ${deviceId} could not be sent: ${String(err)}`);
      });
    const previous = this._pushQueues.get(deviceId) ?? Promise.resolve();
    const run = previous.then(safely, safely);
    this._pushQueues.set(deviceId, run);
    // An empty, settled queue need not be kept. Never remove a newer one.
    void run.then(() => {
      if (this._pushQueues.get(deviceId) === run) this._pushQueues.delete(deviceId);
    });
    await run;
  }

  /** The raw key of a paired phone, or none when it is not paired. */
  private async _deviceKey(deviceId: string): Promise<Uint8Array | undefined> {
    let devices;
    try {
      devices = await this._options.devices.list();
    } catch (err) {
      this._log(`the paired phones could not be read: ${String(err)}`);
      return undefined;
    }
    const device = devices.find((d) => d.id === deviceId);
    if (!device) return undefined;
    try {
      return base64Decode(device.key);
    } catch {
      this._log(`the key of the phone ${deviceId} is unreadable`);
      return undefined;
    }
  }

  /**
   * Keep a message for a phone that is being caught up.
   *
   * The room is bounded, by count and by size: a catch-up that never
   * finishes must not hold the host's memory. The **oldest** message goes
   * first — the newest one is the state the phone is in, and a phone that
   * shows a stale status is worse than one that misses an old one.
   */
  private _defer(state: PhoneState, message: HostMessage): void {
    state.deferred.push(message);
    state.deferredBytes += byteSizeOf(message);
    while (
      state.deferred.length > REMOTE_MAX_DEFERRED_PER_PHONE ||
      (state.deferredBytes > REMOTE_MAX_DEFERRED_BYTES_PER_PHONE && state.deferred.length > 1)
    ) {
      const dropped = state.deferred.shift();
      if (!dropped) break;
      state.deferredBytes -= byteSizeOf(dropped);
    }
  }

  /** Add a message to a phone's queue. */
  private _queue(state: PhoneState, seq: number, message: HostMessage): void {
    state.pending.push({ seq, message });
    state.pendingBytes += byteSizeOf(message);
    // A phone that is not live yet has its events kept until its catch-up
    // is done; the queue is bounded, because the catch-up gives the phone
    // the events of the turn from the buffer anyway. The bound is by count
    // **and** by size: a tool's output is megabytes, and five hundred of
    // them are half a gigabyte.
    while (
      state.pending.length > REMOTE_MAX_PENDING_PER_PHONE ||
      (state.pendingBytes > REMOTE_MAX_PENDING_BYTES_PER_PHONE && state.pending.length > 1)
    ) {
      const dropped = state.pending.shift();
      if (!dropped) break;
      state.pendingBytes -= byteSizeOf(dropped.message);
      // An event that is dropped is an event the phone will never be
      // sent: a live phone that misses one is missing a part of the
      // conversation, and it must not go on as if it had everything. It
      // is caught up again instead (§6.3).
      if (dropped.seq > state.reserved) {
        if (state.catchup) {
          // An event before the snapshot is covered by it; one after the
          // snapshot is lost, and the catch-up is **not** whole: the phone
          // must not be taken for live.
          const covered = state.catchup.snapshot;
          if (covered !== undefined && dropped.seq > covered) state.catchup.overflowed = true;
        } else if (state.ready) {
          this._notLive(state);
        }
      }
    }
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = undefined;
      this._flush();
    }, REMOTE_BATCH_INTERVAL_MS);
    this._timer.unref?.();
  }

  /**
   * Send the batches that have been collected.
   *
   * The batches of one phone leave **one after another**: the frames must
   * keep their order, and a batch is only forgotten once it has gone out.
   */
  private _flush(): void {
    for (const state of this._phones.values()) {
      // A phone that has not greeted is not sent the room (§6.3); its
      // events wait for its catch-up.
      if (!state.ready) continue;
      this._scheduleFlush(state);
    }
  }

  /**
   * Hand the events that are waiting to a batch.
   *
   * The events are **reserved** now, not when the batch has gone out: a
   * second flush that starts while the first is on its way must not take
   * the same events again.
   */
  private _scheduleFlush(state: PhoneState): void {
    if (!state.ready) return;
    const mine = state.pending.filter(
      (entry) => entry.seq > state.cursor && entry.seq > state.reserved,
    );
    if (mine.length === 0) return;
    const last = mine[mine.length - 1];
    if (last) state.reserved = last.seq;
    // The token is taken **now**: the batch belongs to the phone's state
    // as it is now, and it may not touch the state any more when the
    // phone has been caught up again, reset, or handshaked meanwhile.
    const token = this._token(state);
    const run = state.flush.then(
      () => this._flushTo(state, mine, token),
      () => this._flushTo(state, mine, token),
    );
    state.flush = run.catch(() => undefined);
  }

  /**
   * Send one phone's batch, and forget it only when it has gone out.
   *
   * A batch that could not be sent is **not** forgotten: the events it
   * carried are not known to have arrived, and the cursor may not move
   * past them. The phone is not taken for live any more — it has to be
   * caught up again, and then it gets the transcript and the events of the
   * turn that is running.
   */
  private async _flushTo(
    state: PhoneState,
    mine: Array<{ seq: number; message: HostMessage }>,
    token: CatchupToken,
  ): Promise<void> {
    for (const chunk of splitBySize(mine.map((entry) => entry.message))) {
      if (!this._valid(state, token)) {
        // The phone is not live any more, it is a new connection, or a
        // catch-up is under way: the batch belongs to a moment that is
        // over.
        return;
      }
      const sent = await this._deliver(state, { t: 'hostBatch', messages: chunk });
      if (!sent) {
        this._log('a batch could not be sent to a phone — it must be caught up again');
        if (this._valid(state, token)) this._notLive(state);
        return;
      }
    }
    // Only now are the events delivered: the cursor may move.
    if (!this._valid(state, token)) return;
    const last = mine[mine.length - 1];
    if (last) state.cursor = last.seq;
    // The delivered events leave the queue; the ones that arrived while
    // the batch was on its way stay.
    const delivered = new Set(mine.map((entry) => entry.seq));
    state.pending = state.pending.filter((entry) => !delivered.has(entry.seq));
    state.pendingBytes = state.pending.reduce(
      (sum, entry) => sum + byteSizeOf(entry.message),
      0,
    );
  }

  /**
   * A phone is not live: it has to be caught up again.
   *
   * What it was shown is not known to have arrived, so the events it was
   * owed are dropped and the cursor goes back to the beginning — the next
   * catch-up gives it the transcript and the events of the turn that is
   * running, and nothing is missed.
   *
   * The phone is **told**: it knows that what it has is not the room, and
   * it asks for the catch-up again (§6.3). And the work that was under
   * way is fenced — a batch that is on its way belongs to the state that
   * was replaced.
   */
  private _notLive(state: PhoneState): void {
    state.ready = false;
    state.cursor = 0;
    state.reserved = 0;
    state.pending = [];
    state.pendingBytes = 0;
    state.incarnation += 1;
    // The notice is best effort: the phone that does not get it asks for
    // the catch-up again when it opens the room.
    void this._deliver(state, { t: 'hostMessage', message: { type: 'sessionReset' } });
  }

  /**
   * Send one message to a phone, and see whether it went.
   *
   * A message that could not be sent is not known to have arrived: the
   * phone is not taken for live any more, and it has to be caught up
   * again. A failure that belongs to an older connection is not the new
   * connection's business.
   */
  private _sendLive(state: PhoneState, message: HostMessage): void {
    const token = this._token(state);
    void this._deliver(state, { t: 'hostMessage', message }).then((sent) => {
      if (sent) return;
      if (!this._valid(state, token)) return;
      this._log('a message could not be sent to a phone — it must be caught up again');
      this._notLive(state);
    });
  }

  /**
   * The token of the phone's state as it is now.
   *
   * Every asynchronous operation carries one, and may only touch the
   * phone's state while it still holds (§6.3).
   */
  private _token(state: PhoneState): CatchupToken {
    return {
      epoch: state.epoch,
      generation: this._generation,
      incarnation: state.incarnation,
    };
  }

  /**
   * Whether the token still describes the phone's state.
   *
   * A revoked phone's state is never valid: nothing of the room may go to
   * it, whatever was under way when it was revoked (§5.3).
   */
  private _valid(state: PhoneState, token: CatchupToken): boolean {
    return (
      !state.revoked &&
      token.generation === this._generation &&
      token.epoch === state.epoch &&
      token.incarnation === state.incarnation
    );
  }

  /**
   * Whether the catch-up has run out of time.
   *
   * The bound is on the **whole** catch-up: the status, the transcript,
   * the events, the questions and the messages that waited — every one of
   * them is a wait, and a catch-up that waits for ever keeps the phone
   * from being caught up again (§6.3).
   */
  private _expired(deadline: number): boolean {
    return Date.now() > deadline;
  }

  /**
   * Whether the catch-up that is under way still belongs to the world.
   *
   * The check is made after every wait and before every send: a catch-up
   * that belongs to a connection or a session that is gone must not send
   * anything more, nor mark the phone as live.
   */
  private _stale(state: PhoneState, token: CatchupToken): boolean {
    return !this._valid(state, token);
  }

  /**
   * Read the transcript, in the time the catch-up has left.
   *
   * A transcript that does not come in time is a transcript that could
   * not be read: the catch-up fails and the phone stays where it is.
   */
  private async _readTranscript(deadline: number): Promise<unknown[] | null> {
    const left = deadline - Date.now();
    if (left <= 0) {
      this._log('the catch-up ran out of time before the transcript was read');
      return null;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), left);
      timer.unref?.();
    });
    try {
      const messages = await Promise.race([
        this._options.bridge.catchupMessages(),
        expiry,
      ]);
      if (messages === undefined) {
        this._log('the transcript did not come in time — the phone is not filled in');
        return null;
      }
      return messages;
    } catch (err) {
      // A transcript that could not be read is not an empty one: the
      // catch-up fails and the phone stays where it is.
      this._log(`the transcript could not be read: ${String(err)}`);
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private _clearTimer(): void {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = undefined;
    }
  }

  private _log(line: string): void {
    this._options.log?.(`[remote] ${line}`);
  }
}

/** The id of a question card, or of its withdrawal. */
function dialogIdOf(message: HostMessage): string | undefined {
  if (message.type !== 'uiDialog' && message.type !== 'uiDialogCancel') return undefined;
  return message.id;
}

/** The JSON of an empty batch — what every batch costs before its messages. */
const BATCH_ENVELOPE_BYTES = sizeOfJson({ t: 'hostBatch', messages: [] });

/**
 * Cut a batch into batches of at most {@link REMOTE_MAX_BATCH_BYTES}.
 *
 * The size is the whole `hostBatch`'s JSON — its own fields, the brackets
 * and the commas between the messages included. A batch that would be
 * larger, or that would carry more messages than the inner protocol
 * accepts, is **split**, never truncated: a truncated message is a corrupt
 * one, and the receiver could not tell the difference (§6.2).
 *
 * A single message that is larger than the bound goes in a batch of its
 * own. That is not a frame over the relay's cap: the session sends any
 * message larger than a part in parts (§5.1, `remote-parts` of
 * `@sqowe/remote-protocol`).
 */
export function splitBySize(messages: HostMessage[]): HostMessage[][] {
  const chunks: HostMessage[][] = [];
  let current: HostMessage[] = [];
  let size = BATCH_ENVELOPE_BYTES;
  for (const message of messages) {
    const messageSize = byteSizeOf(message);
    // The message, and the comma before it when it is not the first.
    const tooBig = current.length > 0 && size + 1 + messageSize > REMOTE_MAX_BATCH_BYTES;
    const tooMany = current.length >= REMOTE_MAX_BATCH_MESSAGES;
    if (tooBig || tooMany) {
      chunks.push(current);
      current = [];
      size = BATCH_ENVELOPE_BYTES;
    }
    size += (current.length > 0 ? 1 : 0) + messageSize;
    current.push(message);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * The size of a message, roughly — the batch's bound is a guard, not a ledger.
 *
 * The strings are counted: a tool's output is megabytes, and a bound that
 * did not see them would be no bound at all. The count is the **shared**
 * one (§6.3): the same bytes the catch-up buffer and the phones' queues
 * are counted in, so that a bound means the same thing everywhere.
 */
export function byteSizeOf(message: HostMessage): number {
  return sizeOfJson(message);
}
