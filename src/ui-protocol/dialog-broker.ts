/**
 * DialogBroker — the one owner of every blocking question pi asks, whatever
 * shows it (docs/design/remote-control.md §7.2).
 *
 * A blocking `extension_ui_request` (`select`, `confirm`, `input`, `editor`)
 * may be on screen in several places at once: in VS Code — as a card in the
 * chat panel, or in one of VS Code's own dialogs — and, while Remote Control
 * runs, on every connected phone. pi takes exactly one answer. This is where
 * that is decided: the **first** answer from any place wins, every place is
 * then told to take the question back, and an answer that comes after it is
 * refused and named late — so that the surface that sent it can say so.
 *
 * The broker decides; it shows nothing and does not talk to pi. Each place
 * registers how it is taken back, and the bridge turns the outcome into the
 * one `extension_ui_response`. It imports nothing from `vscode`, so the rules
 * are tested without the VS Code runtime.
 */

import { MAX_DIALOG_ANSWER_CHARS, MAX_EDITOR_ANSWER_CHARS } from '../shared/limits';
import type { UiDialogAnswerValue, UiDialogCancelMessage, UiDialogMessage } from '../shared/messages';

/** Who gave an answer. */
export type DialogAnswerer =
  /** The card in the chat panel. */
  | { place: 'panel' }
  /** One of VS Code's own dialogs — a quick pick, an input box, the editor, the modal. */
  | { place: 'native' }
  /** A phone, in Remote Control. */
  | { place: 'phone'; deviceId: string };

/**
 * The answer that settled a question, and who gave it — as a **record**:
 * what the other places show in their note, and what an answer that came
 * second is told. A text longer than {@link SETTLED_NOTE_CHARS} is cut; the
 * whole answer goes to pi alone, in the outcome.
 */
export interface DialogSettlement {
  answer: UiDialogAnswerValue;
  by: DialogAnswerer;
}

/** Why a question is taken back from a place. */
export type DialogWithdrawReason = Exclude<UiDialogCancelMessage['reason'], 'alreadyAnswered'>;

/**
 * Why a question ended without an answer.
 *
 * - `timeout` — pi's own deadline passed, and pi has answered itself.
 * - `sessionReset` — the conversation was replaced; pi is told the question
 *   was cancelled.
 * - `agentStopped` — pi is gone, and there is nobody to answer.
 */
export type DialogEndReason = 'timeout' | 'sessionReset' | 'agentStopped';

/** One place that shows a question. */
export interface DialogPlace {
  /**
   * Take the question back.
   *
   * Called exactly once on every place the question is shown — the place
   * that answered included: it has nothing to take back, but it may have
   * something to forget. `settled` is the answer that won, when the reason
   * is `answeredElsewhere`.
   */
  withdraw(reason: DialogWithdrawReason, settled?: DialogSettlement): void;
}

/** How a question ended. */
export type DialogOutcome =
  | { kind: 'answered'; answer: UiDialogAnswerValue; by: DialogAnswerer }
  | { kind: 'ended'; reason: DialogEndReason };

/** What became of an answer that was offered. */
export type DialogSettleResult =
  /** It won: it is the answer. */
  | { status: 'settled' }
  /** Another answer won first — `winner` is that one. */
  | { status: 'late'; winner: DialogSettlement }
  /** No question with this id is open, and none was answered lately. */
  | { status: 'unknown' }
  /** It cannot answer this question; the question stays open. */
  | { status: 'refused'; why: string };

/**
 * How many answered questions are remembered.
 *
 * Enough to tell an answer that lost by a moment from one for a question
 * nobody asked: the surfaces answer within a few frames of each other, not
 * dozens of questions apart.
 */
export const RECENTLY_SETTLED = 64;

/**
 * The longest text a settlement record carries.
 *
 * The record is a note — "answered in VS Code: …" — and the answers it is
 * kept for are remembered by the dozen. VS Code's own editor is not bounded,
 * so a record of its answer is cut: the note does not need the whole text,
 * and dozens of long texts must not stay in memory after their questions
 * are over. Every other answer fits whole — an option pi sent, or a short
 * reply — so a card can still tell which of its options was chosen.
 */
export const SETTLED_NOTE_CHARS = MAX_DIALOG_ANSWER_CHARS;

interface OpenQuestion {
  card: UiDialogMessage;
  places: Map<string, DialogPlace>;
  resolve: (outcome: DialogOutcome) => void;
}

export class DialogBroker {
  /** The questions pi is waiting on, in the order they were asked. */
  private readonly _open = new Map<string, OpenQuestion>();
  /** The answers that settled the latest questions — for the late ones. */
  private readonly _settled = new Map<string, DialogSettlement>();
  /** Who wants to know that a question was opened — the push notifications. */
  private readonly _openedListeners = new Set<(card: UiDialogMessage) => void>();
  /** Who wants to know how many questions are open — the phones' loader. */
  private readonly _sizeListeners = new Set<() => void>();

  constructor(private readonly _log: (line: string) => void = () => undefined) {}

  /**
   * Hear every change in how many questions are open ({@link size}): a
   * question was opened, answered or ended. Returns how to stop.
   *
   * A phone's loader shows the number for this computer while another app's
   * UI is on screen (docs/design/remote-kit-adoption.md §4). A listener is
   * told once the change is complete, and a listener that throws changes
   * nothing about the question.
   */
  public onSizeChanged(listener: () => void): () => void {
    this._sizeListeners.add(listener);
    return () => {
      this._sizeListeners.delete(listener);
    };
  }

  /**
   * Hear every question that is opened, whatever shows it — the point the
   * push notifications start from (design doc §9). Returns how to stop.
   *
   * A listener is told after the question is open, and a listener that
   * throws changes nothing about the question.
   */
  public onOpened(listener: (card: UiDialogMessage) => void): () => void {
    this._openedListeners.add(listener);
    return () => {
      this._openedListeners.delete(listener);
    };
  }

  /**
   * Open a question. The promise settles once, with the answer that won or
   * with the reason the question ended without one.
   *
   * The card is the question as every surface draws it — the phones' copy,
   * and the panel's when the panel shows it.
   */
  public open(card: UiDialogMessage): Promise<DialogOutcome> {
    // pi's ids are UUIDs, so a question asked twice is a fault in the
    // protocol. The earlier question is ended rather than replaced:
    // replacing it would leave its promise unsettled and its places on
    // screen. Ended as a reset, it is answered as cancelled — what the host
    // did before the broker existed. A loop, not a check: a place taken back
    // here may itself ask under the same id, and that question must be ended
    // too rather than overwritten below.
    for (let earlier = this._open.get(card.id); earlier; earlier = this._open.get(card.id)) {
      this._log(`[DialogBroker] question ${card.id} was asked twice — the earlier one is ended`);
      this._end(card.id, earlier, 'sessionReset');
    }
    // An id answered before and asked again is a new question, not a late one.
    this._settled.delete(card.id);
    const outcome = new Promise<DialogOutcome>((resolve) => {
      this._open.set(card.id, { card, places: new Map(), resolve });
    });
    for (const listener of [...this._openedListeners]) {
      try {
        listener(card);
      } catch (err) {
        this._log(`[DialogBroker] a listener of question ${card.id} failed: ${String(err)}`);
      }
    }
    this._sizeChanged();
    return outcome;
  }

  /**
   * A place shows the question; `withdraw` is how it is taken back.
   *
   * `key` names the place (`panel`, `native`, `phones`): a place that
   * attaches again replaces itself. False when the question is no longer
   * open — it was answered or ended while the place was getting ready — and
   * the place must then not show it.
   */
  public attach(id: string, key: string, place: DialogPlace): boolean {
    const question = this._open.get(id);
    if (!question) return false;
    question.places.set(key, place);
    return true;
  }

  /** Whether pi is still waiting for an answer to this question. */
  public isOpen(id: string): boolean {
    return this._open.has(id);
  }

  /** The card of an open question. */
  public card(id: string): UiDialogMessage | undefined {
    return this._open.get(id)?.card;
  }

  /** The cards of every open question, in the order they were asked. */
  public openCards(): UiDialogMessage[] {
    return [...this._open.values()].map((question) => question.card);
  }

  /** How many questions are open. */
  public get size(): number {
    return this._open.size;
  }

  /**
   * An answer from one place.
   *
   * The first answer that can answer the question wins: the question is
   * closed, every place is taken back, and the outcome is the answer. An
   * answer of the wrong kind is refused and changes nothing — a phone that
   * sends one must not close the question for everyone else.
   */
  public settle(id: string, answer: UiDialogAnswerValue, by: DialogAnswerer): DialogSettleResult {
    const question = this._open.get(id);
    if (!question) {
      const winner = this._settled.get(id);
      return winner ? { status: 'late', winner } : { status: 'unknown' };
    }
    const why = refusal(question.card, answer, by);
    if (why !== undefined) return { status: 'refused', why };

    // Closed before anything else happens: a place that is taken back may
    // answer from inside its own withdrawal (a dialog that hides reports how
    // it was hidden), and that answer must find the question already settled.
    this._open.delete(id);
    const settled: DialogSettlement = { answer: recordOf(answer), by };
    this._remember(id, settled);
    this._withdraw(id, question, 'answeredElsewhere', settled);
    question.resolve({ kind: 'answered', answer, by });
    this._sizeChanged();
    return { status: 'settled' };
  }

  /**
   * pi's deadline for the question passed: pi has answered it itself, and
   * every place is taken back. False when the question was not open.
   */
  public expire(id: string): boolean {
    const question = this._open.get(id);
    if (!question) return false;
    this._end(id, question, 'timeout');
    return true;
  }

  /**
   * End every open question — the session was replaced, or pi is gone.
   * Returns how many were open.
   *
   * The answered questions are forgotten too: they belong to the session
   * or the pi that has gone, and an answer that arrives for one of them now
   * is an answer to nothing.
   */
  public endAll(reason: 'sessionReset' | 'agentStopped'): number {
    this._settled.clear();
    // A snapshot: a place's withdrawal may open or settle another question.
    const open = [...this._open.entries()];
    try {
      for (const [id, question] of open) {
        if (this._open.get(id) === question) this._end(id, question, reason);
      }
    } finally {
      // Cleared again: a question a withdrawal settled meanwhile belongs to
      // what is ending as well.
      this._settled.clear();
    }
    return open.length;
  }

  private _end(id: string, question: OpenQuestion, reason: DialogEndReason): void {
    this._open.delete(id);
    this._withdraw(id, question, reason);
    question.resolve({ kind: 'ended', reason });
    this._sizeChanged();
  }

  /** Tell the listeners that the number of open questions changed. */
  private _sizeChanged(): void {
    for (const listener of [...this._sizeListeners]) {
      try {
        listener();
      } catch (err) {
        this._log(`[DialogBroker] a listener of the open questions failed: ${String(err)}`);
      }
    }
  }

  /**
   * Take a question back from every place it is shown.
   *
   * A place that fails does not keep the others on screen: pi's answer is
   * already decided, and a question left open somewhere would invite a
   * second one.
   */
  private _withdraw(
    id: string,
    question: OpenQuestion,
    reason: DialogWithdrawReason,
    settled?: DialogSettlement,
  ): void {
    const places = [...question.places.entries()];
    question.places.clear();
    for (const [key, place] of places) {
      try {
        place.withdraw(reason, settled);
      } catch (err) {
        this._log(`[DialogBroker] taking question ${id} back from ${key} failed: ${String(err)}`);
      }
    }
  }

  private _remember(id: string, settled: DialogSettlement): void {
    this._settled.delete(id);
    this._settled.set(id, settled);
    while (this._settled.size > RECENTLY_SETTLED) {
      const oldest = this._settled.keys().next().value;
      if (oldest === undefined) break;
      this._settled.delete(oldest);
    }
  }
}

/**
 * The record of an answer: the answer itself, with a text longer than
 * {@link SETTLED_NOTE_CHARS} cut — on a character boundary, so that a cut
 * never leaves half of a character — and marked with an ellipsis.
 */
function recordOf(answer: UiDialogAnswerValue): UiDialogAnswerValue {
  if (typeof answer.value !== 'string' || answer.value.length <= SETTLED_NOTE_CHARS) return answer;
  let end = SETTLED_NOTE_CHARS - 1;
  const last = answer.value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { value: `${answer.value.slice(0, end)}…` };
}

/**
 * Why an answer cannot answer this question — or `undefined` when it can.
 *
 * A dismissal answers every kind. `confirm` is answered Yes or No; every
 * other kind with text. The text an answer may carry depends on the kind,
 * which only the broker knows: an `editor` returns the text it was given,
 * edited, while any other answer is an option or a short reply. VS Code's own
 * dialogs are not bounded — the editor's document is what the user wrote.
 */
function refusal(card: UiDialogMessage, answer: UiDialogAnswerValue, by: DialogAnswerer): string | undefined {
  if (answer.cancelled === true) return undefined;
  if (card.kind === 'confirm') {
    return typeof answer.confirmed === 'boolean' ? undefined : 'a confirm question is answered Yes or No';
  }
  if (typeof answer.value !== 'string') return `a ${card.kind} question is answered with text`;
  if (by.place === 'native') return undefined;
  const limit = card.kind === 'editor' ? MAX_EDITOR_ANSWER_CHARS : MAX_DIALOG_ANSWER_CHARS;
  if (answer.value.length > limit) return `the answer is longer than ${limit} characters`;
  return undefined;
}
