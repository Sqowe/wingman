/**
 * Tests for the DialogBroker — one owner for every blocking question, the
 * first answer wins (docs/design/remote-control.md §7.2).
 *
 * The broker shows nothing; a place is a function that takes the question
 * back. The tests play the places with recorders, and check the three things
 * the broker is for: pi is given exactly one outcome, every place is taken
 * back exactly once, and an answer that came second is told so.
 */

import { describe, expect, it } from 'vitest';
import {
  DialogBroker,
  RECENTLY_SETTLED,
  SETTLED_NOTE_CHARS,
  type DialogOutcome,
  type DialogPlace,
  type DialogSettlement,
  type DialogWithdrawReason,
} from './dialog-broker';
import { MAX_DIALOG_ANSWER_CHARS, MAX_EDITOR_ANSWER_CHARS } from '../shared/limits';
import type { UiDialogMessage } from '../shared/messages';

/** A card of a kind. */
function card(id: string, kind: UiDialogMessage['kind'] = 'select'): UiDialogMessage {
  return { type: 'uiDialog', id, kind, question: `Question ${id}?`, options: [] };
}

/** A place that records how it was taken back. */
function recorder(): DialogPlace & { calls: Array<{ reason: DialogWithdrawReason; settled?: DialogSettlement }> } {
  const calls: Array<{ reason: DialogWithdrawReason; settled?: DialogSettlement }> = [];
  return {
    calls,
    withdraw(reason, settled) {
      calls.push({ reason, ...(settled ? { settled } : {}) });
    },
  };
}

/** Whether a promise has settled, without waiting for it. */
async function settledNow<T>(promise: Promise<T>): Promise<{ done: boolean; value?: T }> {
  const marker = Symbol('pending');
  const value = await Promise.race([promise, Promise.resolve(marker)]);
  return value === marker ? { done: false } : { done: true, value: value as T };
}

describe('DialogBroker — the first answer wins', () => {
  it('settles the question with the first answer and takes it back everywhere', async () => {
    const broker = new DialogBroker();
    const outcome = broker.open(card('q1'));
    const panel = recorder();
    const phones = recorder();
    broker.attach('q1', 'panel', panel);
    broker.attach('q1', 'phones', phones);

    const result = broker.settle('q1', { value: 'Allow once' }, { place: 'phone', deviceId: 'd1' });

    expect(result).toEqual({ status: 'settled' });
    expect(await outcome).toEqual({
      kind: 'answered',
      answer: { value: 'Allow once' },
      by: { place: 'phone', deviceId: 'd1' },
    });
    // Every place hears it once — the phones' place included: the phone that
    // answered is one of several, and the others must be taken back.
    const settled = { answer: { value: 'Allow once' }, by: { place: 'phone', deviceId: 'd1' } };
    expect(panel.calls).toEqual([{ reason: 'answeredElsewhere', settled }]);
    expect(phones.calls).toEqual([{ reason: 'answeredElsewhere', settled }]);
    expect(broker.isOpen('q1')).toBe(false);
  });

  it('names a second answer late, with the answer that won', async () => {
    const broker = new DialogBroker();
    void broker.open(card('q1'));
    broker.settle('q1', { value: 'Deny' }, { place: 'native' });

    const second = broker.settle('q1', { value: 'Allow once' }, { place: 'phone', deviceId: 'd1' });

    expect(second).toEqual({
      status: 'late',
      winner: { answer: { value: 'Deny' }, by: { place: 'native' } },
    });
  });

  it('gives pi one outcome however many answers arrive', async () => {
    const broker = new DialogBroker();
    const outcomes: DialogOutcome[] = [];
    void broker.open(card('q1')).then((o) => outcomes.push(o));
    broker.settle('q1', { value: 'a' }, { place: 'panel' });
    broker.settle('q1', { value: 'b' }, { place: 'phone', deviceId: 'd1' });
    broker.settle('q1', { cancelled: true }, { place: 'native' });
    await Promise.resolve();
    await Promise.resolve();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ kind: 'answered', answer: { value: 'a' } });
  });

  it('counts a dismissal as the answer', async () => {
    const broker = new DialogBroker();
    const outcome = broker.open(card('q1'));
    const phones = recorder();
    broker.attach('q1', 'phones', phones);
    broker.settle('q1', { cancelled: true }, { place: 'native' });
    expect(await outcome).toEqual({ kind: 'answered', answer: { cancelled: true }, by: { place: 'native' } });
    expect(phones.calls[0]).toEqual({
      reason: 'answeredElsewhere',
      settled: { answer: { cancelled: true }, by: { place: 'native' } },
    });
  });

  it('does not know an answer for a question nobody asked', () => {
    const broker = new DialogBroker();
    expect(broker.settle('nobody', { value: 'x' }, { place: 'panel' })).toEqual({ status: 'unknown' });
  });

  it('settles a question that a place answers from inside its own withdrawal only once', async () => {
    // A quick pick that is hidden reports how it was hidden; if a place got
    // that wrong and answered, the answer must find the question settled.
    const broker = new DialogBroker();
    const outcome = broker.open(card('q1'));
    let inner: unknown;
    broker.attach('q1', 'native', {
      withdraw: () => {
        inner = broker.settle('q1', { cancelled: true }, { place: 'native' });
      },
    });
    broker.settle('q1', { value: 'yes' }, { place: 'panel' });
    expect(inner).toMatchObject({ status: 'late' });
    expect(await outcome).toMatchObject({ kind: 'answered', answer: { value: 'yes' } });
  });

  it('takes the question back from the other places when one of them fails', async () => {
    const lines: string[] = [];
    const broker = new DialogBroker((line) => lines.push(line));
    const outcome = broker.open(card('q1'));
    broker.attach('q1', 'native', {
      withdraw: () => {
        throw new Error('gone');
      },
    });
    const phones = recorder();
    broker.attach('q1', 'phones', phones);
    broker.settle('q1', { value: 'x' }, { place: 'panel' });
    expect(phones.calls).toHaveLength(1);
    expect(await outcome).toMatchObject({ kind: 'answered' });
    expect(lines.some((line) => line.includes('native') && line.includes('gone'))).toBe(true);
  });
});

describe('DialogBroker — an answer must fit the question', () => {
  it('answers a confirm question Yes or No, never with text', async () => {
    const broker = new DialogBroker();
    const outcome = broker.open(card('q1', 'confirm'));
    const refused = broker.settle('q1', { value: 'Yes' }, { place: 'phone', deviceId: 'd1' });
    expect(refused.status).toBe('refused');
    // Refused changes nothing: the question is still open for everyone else.
    expect(broker.isOpen('q1')).toBe(true);
    expect((await settledNow(outcome)).done).toBe(false);

    expect(broker.settle('q1', { confirmed: false }, { place: 'panel' })).toEqual({ status: 'settled' });
    expect(await outcome).toMatchObject({ kind: 'answered', answer: { confirmed: false } });
  });

  it('answers every other kind with text, never Yes or No', () => {
    for (const kind of ['select', 'multiSelect', 'text', 'editor'] as const) {
      const broker = new DialogBroker();
      void broker.open(card('q1', kind));
      expect(broker.settle('q1', { confirmed: true }, { place: 'panel' }).status, kind).toBe('refused');
      expect(broker.settle('q1', { value: 'x' }, { place: 'panel' }).status, kind).toBe('settled');
    }
  });

  it('accepts a dismissal for every kind', () => {
    for (const kind of ['select', 'multiSelect', 'text', 'confirm', 'editor'] as const) {
      const broker = new DialogBroker();
      void broker.open(card('q1', kind));
      expect(broker.settle('q1', { cancelled: true }, { place: 'phone', deviceId: 'd' }).status, kind).toBe(
        'settled',
      );
    }
  });

  it('bounds a surface\'s answer by the kind of the question', () => {
    const broker = new DialogBroker();
    void broker.open(card('select', 'select'));
    void broker.open(card('editor', 'editor'));
    const phone = { place: 'phone', deviceId: 'd' } as const;

    const long = 'x'.repeat(MAX_DIALOG_ANSWER_CHARS + 1);
    expect(broker.settle('select', { value: long }, phone).status).toBe('refused');
    expect(broker.settle('select', { value: 'x'.repeat(MAX_DIALOG_ANSWER_CHARS) }, phone).status).toBe('settled');

    // An editor returns the text it was given, edited — far longer.
    expect(broker.settle('editor', { value: 'x'.repeat(MAX_EDITOR_ANSWER_CHARS + 1) }, phone).status).toBe(
      'refused',
    );
    expect(broker.settle('editor', { value: long }, phone).status).toBe('settled');
  });

  it('does not bound what VS Code\'s own dialogs answer', () => {
    // The editor's document is what the user wrote at the computer.
    const broker = new DialogBroker();
    void broker.open(card('q1', 'editor'));
    const huge = 'x'.repeat(MAX_EDITOR_ANSWER_CHARS + 1);
    expect(broker.settle('q1', { value: huge }, { place: 'native' }).status).toBe('settled');
  });
});

describe('DialogBroker — a question that ends without an answer', () => {
  it('takes the question back when pi\'s deadline passes', async () => {
    const broker = new DialogBroker();
    const outcome = broker.open(card('q1'));
    const panel = recorder();
    broker.attach('q1', 'panel', panel);

    expect(broker.expire('q1')).toBe(true);
    expect(await outcome).toEqual({ kind: 'ended', reason: 'timeout' });
    expect(panel.calls).toEqual([{ reason: 'timeout' }]);
    // Too late now: pi answered itself, and nobody won.
    expect(broker.settle('q1', { value: 'x' }, { place: 'panel' })).toEqual({ status: 'unknown' });
    expect(broker.expire('q1')).toBe(false);
  });

  it('ends every open question when the session is replaced or pi is gone', async () => {
    for (const reason of ['sessionReset', 'agentStopped'] as const) {
      const broker = new DialogBroker();
      const a = broker.open(card('a'));
      const b = broker.open(card('b'));
      const placeA = recorder();
      const placeB = recorder();
      broker.attach('a', 'native', placeA);
      broker.attach('b', 'phones', placeB);

      expect(broker.endAll(reason)).toBe(2);
      expect(await a).toEqual({ kind: 'ended', reason });
      expect(await b).toEqual({ kind: 'ended', reason });
      expect(placeA.calls).toEqual([{ reason }]);
      expect(placeB.calls).toEqual([{ reason }]);
      expect(broker.size).toBe(0);
    }
  });

  it('ends nothing when nothing is open', () => {
    expect(new DialogBroker().endAll('agentStopped')).toBe(0);
  });

  it('ends a question that is asked a second time with the same id', async () => {
    const lines: string[] = [];
    const broker = new DialogBroker((line) => lines.push(line));
    const first = broker.open(card('q1'));
    const place = recorder();
    broker.attach('q1', 'panel', place);
    const second = broker.open(card('q1'));

    expect(await first).toEqual({ kind: 'ended', reason: 'sessionReset' });
    expect(place.calls).toEqual([{ reason: 'sessionReset' }]);
    expect(broker.isOpen('q1')).toBe(true);
    expect((await settledNow(second)).done).toBe(false);
    expect(lines.some((line) => line.includes('twice'))).toBe(true);
  });

  it('ends a question asked again from inside the ending of the earlier one', async () => {
    // A place taken back while a duplicate is ended asks under the same id:
    // that question must be ended too, never overwritten and left waiting.
    const broker = new DialogBroker();
    void broker.open(card('q1'));
    let inner: Promise<DialogOutcome> | undefined;
    broker.attach('q1', 'native', {
      withdraw: () => {
        inner ??= broker.open(card('q1'));
      },
    });
    const outer = broker.open(card('q1'));

    expect(inner).toBeDefined();
    expect(await inner).toEqual({ kind: 'ended', reason: 'sessionReset' });
    expect((await settledNow(outer)).done).toBe(false);
    expect(broker.size).toBe(1);
    expect(broker.settle('q1', { value: 'x' }, { place: 'panel' })).toEqual({ status: 'settled' });
    expect(await outer).toMatchObject({ kind: 'answered' });
  });
});

describe('DialogBroker — the places', () => {
  it('does not let a place show a question that is no longer open', () => {
    const broker = new DialogBroker();
    void broker.open(card('q1'));
    broker.settle('q1', { value: 'x' }, { place: 'phone', deviceId: 'd' });
    // The editor's document was still opening when the phone answered.
    expect(broker.attach('q1', 'native', recorder())).toBe(false);
    expect(broker.attach('never', 'native', recorder())).toBe(false);
  });

  it('replaces a place that attaches again under the same name', () => {
    const broker = new DialogBroker();
    void broker.open(card('q1'));
    const first = recorder();
    const second = recorder();
    broker.attach('q1', 'panel', first);
    broker.attach('q1', 'panel', second);
    broker.settle('q1', { value: 'x' }, { place: 'native' });
    expect(first.calls).toEqual([]);
    expect(second.calls).toHaveLength(1);
  });

  it('lists the cards of the open questions in the order they were asked', () => {
    const broker = new DialogBroker();
    void broker.open(card('a'));
    void broker.open(card('b', 'confirm'));
    void broker.open(card('c'));
    broker.settle('b', { confirmed: true }, { place: 'panel' });
    expect(broker.openCards().map((c) => c.id)).toEqual(['a', 'c']);
    expect(broker.card('c')?.id).toBe('c');
    expect(broker.card('b')).toBeUndefined();
  });
});

describe('DialogBroker — what it remembers', () => {
  it('forgets the oldest answered question once it has remembered enough', () => {
    const broker = new DialogBroker();
    for (let i = 0; i <= RECENTLY_SETTLED; i++) {
      void broker.open(card(`q${i}`));
      broker.settle(`q${i}`, { value: 'x' }, { place: 'panel' });
    }
    expect(broker.settle('q0', { value: 'y' }, { place: 'panel' })).toEqual({ status: 'unknown' });
    expect(broker.settle('q1', { value: 'y' }, { place: 'panel' }).status).toBe('late');
  });

  it('gives pi the whole answer, and the other places a record of it', async () => {
    // VS Code's own editor is not bounded; the note on a phone does not need
    // the whole text, and dozens of long texts must not stay in memory.
    const broker = new DialogBroker();
    const outcome = broker.open(card('q1', 'editor'));
    const phones = recorder();
    broker.attach('q1', 'phones', phones);
    const whole = 'x'.repeat(SETTLED_NOTE_CHARS * 4);
    broker.settle('q1', { value: whole }, { place: 'native' });

    expect(await outcome).toMatchObject({ answer: { value: whole } });
    const noted = phones.calls[0]?.settled?.answer.value ?? '';
    expect(noted.length).toBeLessThanOrEqual(SETTLED_NOTE_CHARS);
    expect(noted.endsWith('…')).toBe(true);
    const late = broker.settle('q1', { value: 'y' }, { place: 'panel' });
    expect(late.status === 'late' && late.winner.answer.value).toBe(noted);
  });

  it('keeps an answer that fits whole, so a card can tell which option was chosen', () => {
    const broker = new DialogBroker();
    void broker.open(card('q1'));
    const option = 'o'.repeat(SETTLED_NOTE_CHARS);
    broker.settle('q1', { value: option }, { place: 'native' });
    const late = broker.settle('q1', { value: 'y' }, { place: 'panel' });
    expect(late.status === 'late' && late.winner.answer.value).toBe(option);
  });

  it('never cuts a record in the middle of a character', () => {
    const broker = new DialogBroker();
    void broker.open(card('q1', 'editor'));
    // An emoji is two UTF-16 units; put its first half where the cut falls.
    const whole = `${'x'.repeat(SETTLED_NOTE_CHARS - 2)}😀😀😀`;
    broker.settle('q1', { value: whole }, { place: 'native' });
    const late = broker.settle('q1', { value: 'y' }, { place: 'panel' });
    const noted = late.status === 'late' ? (late.winner.answer.value ?? '') : '';
    const beforeMark = noted.charCodeAt(noted.length - 2);
    expect(beforeMark >= 0xd800 && beforeMark <= 0xdbff).toBe(false);
    expect(noted.endsWith('…')).toBe(true);
  });

  it('forgets the answered questions when every question ends', () => {
    const broker = new DialogBroker();
    void broker.open(card('q1'));
    broker.settle('q1', { value: 'x' }, { place: 'panel' });
    broker.endAll('sessionReset');
    expect(broker.settle('q1', { value: 'y' }, { place: 'phone', deviceId: 'd' })).toEqual({ status: 'unknown' });
  });

  it('forgets a question that was answered while every question was ending', () => {
    // Taking question a back answers question b — b belongs to what is
    // ending as well, and must not be remembered after it.
    const broker = new DialogBroker();
    void broker.open(card('a'));
    void broker.open(card('b'));
    broker.attach('a', 'native', {
      withdraw: () => {
        broker.settle('b', { value: 'x' }, { place: 'native' });
      },
    });
    broker.endAll('agentStopped');
    expect(broker.settle('b', { value: 'y' }, { place: 'panel' })).toEqual({ status: 'unknown' });
  });

  it('treats an id asked again after its answer as a new question', async () => {
    const broker = new DialogBroker();
    void broker.open(card('q1'));
    broker.settle('q1', { value: 'first' }, { place: 'panel' });
    const again = broker.open(card('q1'));
    expect(broker.settle('q1', { value: 'second' }, { place: 'panel' })).toEqual({ status: 'settled' });
    expect(await again).toMatchObject({ answer: { value: 'second' } });
  });
});

describe('DialogBroker — the opened questions, for push', () => {
  it('tells its listeners of every question, once it is open', async () => {
    const broker = new DialogBroker();
    const heard: Array<{ id: string; open: boolean }> = [];
    const stop = broker.onOpened((c) => heard.push({ id: c.id, open: broker.isOpen(c.id) }));

    void broker.open(card('q1'));
    void broker.open(card('q2', 'confirm'));
    stop();
    void broker.open(card('q3'));

    expect(heard).toEqual([
      { id: 'q1', open: true },
      { id: 'q2', open: true },
    ]);
  });

  it('opens the question whatever a listener does', async () => {
    const lines: string[] = [];
    const broker = new DialogBroker((line) => lines.push(line));
    broker.onOpened(() => {
      throw new Error('push broke');
    });
    const outcome = broker.open(card('q1'));
    expect(broker.isOpen('q1')).toBe(true);
    broker.settle('q1', { cancelled: true }, { place: 'panel' });
    expect(await outcome).toMatchObject({ kind: 'answered' });
    expect(lines.join('\n')).toMatch(/push broke/);
  });
});

describe('DialogBroker — how many questions are open, for the phones', () => {
  /** The sizes the listener was told, as the broker had them at the time. */
  function listen(broker: DialogBroker): { sizes: number[]; stop: () => void } {
    const sizes: number[] = [];
    const stop = broker.onSizeChanged(() => sizes.push(broker.size));
    return { sizes, stop };
  }

  it('tells of a question opened and of one answered', () => {
    const broker = new DialogBroker();
    const { sizes } = listen(broker);
    void broker.open(card('q1'));
    void broker.open(card('q2'));
    broker.settle('q1', { value: 'a' }, { place: 'panel' });
    expect(sizes).toEqual([1, 2, 1]);
  });

  it('tells of a question that timed out, and of every question ended at once', () => {
    const broker = new DialogBroker();
    void broker.open(card('q1'));
    void broker.open(card('q2'));
    void broker.open(card('q3'));
    const { sizes } = listen(broker);
    broker.expire('q1');
    broker.endAll('agentStopped');
    expect(sizes).toEqual([2, 1, 0]);
  });

  it('tells of the earlier question a repeated id ends, and of the new one', () => {
    const broker = new DialogBroker();
    void broker.open(card('q1'));
    const { sizes } = listen(broker);
    void broker.open(card('q1'));
    expect(sizes).toEqual([0, 1]);
  });

  it('is told once the question is over — after its places are taken back', () => {
    const broker = new DialogBroker();
    void broker.open(card('q1'));
    const order: string[] = [];
    broker.attach('q1', 'panel', { withdraw: () => order.push('withdrawn') });
    broker.onSizeChanged(() => order.push(`size ${broker.size}`));
    broker.settle('q1', { value: 'a' }, { place: 'phone', deviceId: 'd1' });
    expect(order).toEqual(['withdrawn', 'size 0']);
  });

  it('says nothing for an answer that changes nothing', () => {
    const broker = new DialogBroker();
    void broker.open(card('q1', 'confirm'));
    broker.settle('q1', { value: 'yes' }, { place: 'panel' });
    expect(broker.isOpen('q1')).toBe(true);
    const { sizes } = listen(broker);
    // Refused: a confirm is answered Yes or No.
    broker.settle('q1', { value: 'yes' }, { place: 'panel' });
    // The answer that counts — the only change.
    broker.settle('q1', { confirmed: true }, { place: 'panel' });
    // Late, unknown, and a deadline for a question that is over.
    broker.settle('q1', { confirmed: false }, { place: 'panel' });
    broker.settle('nope', { cancelled: true }, { place: 'panel' });
    expect(broker.expire('q1')).toBe(false);
    expect(sizes).toEqual([0]);
  });

  it('stops telling a listener that stopped, and goes on when one throws', () => {
    const lines: string[] = [];
    const broker = new DialogBroker((line) => lines.push(line));
    broker.onSizeChanged(() => {
      throw new Error('badge broke');
    });
    const { sizes, stop } = listen(broker);
    void broker.open(card('q1'));
    stop();
    broker.settle('q1', { value: 'a' }, { place: 'panel' });
    expect(sizes).toEqual([1]);
    expect(broker.isOpen('q1')).toBe(false);
    expect(lines.join('\n')).toMatch(/badge broke/);
  });
});
