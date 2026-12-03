/**
 * Unit tests for the host's half of a phone's session — without a relay.
 *
 * The phone is played directly: the test runs the handshake, seals the
 * phone's frames and opens the host's. What is proved here is the session's
 * own discipline — the order of the frames, the greeting first, the cards
 * that wait for it and what they weigh, the version checks, the UI bundle,
 * and the failures that end a connection. The tests over a real relay, with
 * the hub, are in `device-session.test.ts`.
 */

import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DeviceSession,
  REMOTE_MAX_DEFERRED_BYTES,
  REMOTE_MAX_DEFERRED_CARDS,
  REMOTE_MAX_WITHDRAWN_CARDS,
  type DeviceSessionOptions,
} from './device-session';
import {
  base64Decode,
  base64Encode,
  DIRECTION_DEVICE_TO_HOST,
  DIRECTION_HOST_TO_DEVICE,
  frameAad,
  fromUtf8,
  openFrame,
  sealFrame,
  utf8,
  type RemoteCrypto,
  type RemoteCryptoKey,
} from '../shared/remote-crypto';
import { deriveHandshakeSessionKey } from '../shared/remote-handshake';
import { parseRemoteHandshakeMessage, type RemoteInnerMessage } from '../shared/remote-messages';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;
const DEVICE = 'device-1';
const ROOM = 'room-1';
const DEVICE_KEY = new Uint8Array(32).fill(3);
const BUNDLE = {
  version: '0.4.7',
  hash: 'a'.repeat(64),
  bytes: 2,
  data: base64Encode(utf8('{}')),
};

/** A question card. */
function card(id: string, question = 'Allow?'): RemoteInnerMessage {
  return {
    t: 'hostMessage',
    message: { type: 'uiDialog', id, kind: 'select', question, options: [] },
  };
}

/** A withdrawal of a card. */
function cancel(id: string): RemoteInnerMessage {
  return { t: 'hostMessage', message: { type: 'uiDialogCancel', id, reason: 'answeredElsewhere' } };
}

/**
 * A phone and the session it talks to.
 *
 * Every frame the host sends is kept; `frames()` opens the ones of the
 * current connection, in order.
 */
function makePhone(over: Partial<DeviceSessionOptions> = {}) {
  const sent: string[] = [];
  const received: RemoteInnerMessage[] = [];
  let catchups = 0;
  let handshakes = 0;
  let closedWith: string | undefined;
  let sendOk = true;
  /** The number of the send that fails — counted from one. */
  let failAt: number | undefined;
  let sends = 0;
  const session = new DeviceSession({
    crypto,
    deviceId: DEVICE,
    deviceKey: DEVICE_KEY,
    room: ROOM,
    roomName: 'a folder',
    version: '0.4.7',
    send: (ct) => {
      sends += 1;
      if (!sendOk || sends === failAt) return false;
      sent.push(ct);
      return true;
    },
    ui: { getBundle: async () => BUNDLE },
    events: {
      onMessage: (message) => {
        received.push(message);
      },
      onCatchup: () => {
        catchups += 1;
      },
      onHandshake: () => {
        handshakes += 1;
      },
      onClosed: (reason) => {
        closedWith = reason;
      },
    },
    ...over,
  });

  let key: RemoteCryptoKey | undefined;
  /** Where the current connection's sealed frames begin. */
  let mark = 0;
  let counter = 0;
  let nonceFill = 5;

  const handshake = async (): Promise<void> => {
    const nonce = new Uint8Array(16).fill(nonceFill++);
    await session.onFrame(
      base64Encode(utf8(JSON.stringify({ v: 1, device: DEVICE, nD: base64Encode(nonce) }))),
    );
    const last = sent[sent.length - 1];
    if (!last) throw new Error('the host did not answer the handshake');
    const challenge = parseRemoteHandshakeMessage(JSON.parse(fromUtf8(base64Decode(last))));
    if (!challenge.ok || !('nH' in challenge.message)) throw new Error('expected the challenge');
    key = await deriveHandshakeSessionKey(
      crypto,
      DEVICE_KEY,
      nonce,
      base64Decode(challenge.message.nH),
      ROOM,
    );
    mark = sent.length;
    counter = 0;
  };

  /** Seal one of the phone's messages under the given counter. */
  const seal = async (message: unknown, at = counter++): Promise<string> => {
    if (!key) throw new Error('no handshake');
    const sealed = await sealFrame(
      crypto,
      key,
      at,
      DIRECTION_DEVICE_TO_HOST,
      frameAad(ROOM, DEVICE),
      utf8(JSON.stringify(message)),
    );
    return base64Encode(sealed);
  };

  const hello = (extra: Record<string, unknown> = {}) =>
    seal({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true, ...extra });

  const frames = async (): Promise<Record<string, unknown>[]> => {
    if (!key) return [];
    const out: Record<string, unknown>[] = [];
    for (let i = mark; i < sent.length; i++) {
      const plaintext = await openFrame(
        crypto,
        key,
        i - mark,
        DIRECTION_HOST_TO_DEVICE,
        frameAad(ROOM, DEVICE),
        base64Decode(sent[i]!),
      );
      out.push(JSON.parse(fromUtf8(plaintext)) as Record<string, unknown>);
    }
    return out;
  };

  return {
    session,
    sent,
    received,
    /** The key of the current connection. */
    key: () => key,
    handshake,
    seal,
    hello,
    frames,
    catchups: () => catchups,
    handshakes: () => handshakes,
    closedWith: () => closedWith,
    failSends: () => {
      sendOk = false;
    },
    /** The send after the next `n` ones fails. */
    failAfter: (n: number) => {
      failAt = sends + n + 1;
    },
  };
}

/** Let the queued sends run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('DeviceSession — the frames in order', () => {
  it('handles two frames that arrive together in the order they arrived', async () => {
    // The relay's callback does not wait for the previous frame: both are
    // handed over at once, and the second must not be opened under the
    // first one's counter.
    const phone = makePhone();
    await phone.handshake();
    const hello = await phone.hello();
    const catchup = await phone.seal({ t: 'catchup' });
    const prompt = await phone.seal({ t: 'clientMessage', message: { type: 'sendPrompt', text: 'hi' } });
    await Promise.all([
      phone.session.onFrame(hello),
      phone.session.onFrame(catchup),
      phone.session.onFrame(prompt),
    ]);
    expect(phone.catchups()).toBe(1);
    expect(phone.received).toHaveLength(1);
    expect(phone.received[0]?.t).toBe('clientMessage');
  });

  it('goes on after a frame that does not open', async () => {
    const phone = makePhone();
    await phone.handshake();
    // A frame sealed under a counter the host does not expect.
    const stray = await phone.seal({ t: 'catchup' }, 7);
    const hello = await phone.hello(); // counter 0
    await Promise.all([phone.session.onFrame(stray), phone.session.onFrame(hello)]);
    const frames = await phone.frames();
    expect(frames[0]?.['t']).toBe('helloReply');
  });
});

describe('DeviceSession — the greeting', () => {
  it('answers the greeting first, then sends the bundle the phone lacks', async () => {
    const phone = makePhone();
    await phone.handshake();
    await phone.session.onFrame(await phone.hello());
    await settle();
    const frames = await phone.frames();
    expect(frames.map((f) => f['t'])).toEqual(['helloReply', 'bundle']);
    expect(frames[0]?.['roomName']).toBe('a folder');
  });

  it('does not send the bundle the phone has', async () => {
    const phone = makePhone();
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    expect((await phone.frames()).map((f) => f['t'])).toEqual(['helloReply']);
  });

  it('reads the room\'s name at every greeting', async () => {
    let name = 'first';
    const phone = makePhone({ roomName: () => name });
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    expect((await phone.frames())[0]?.['roomName']).toBe('first');
    name = 'second';
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    expect((await phone.frames())[0]?.['roomName']).toBe('second');
  });

  it('tells a phone of another protocol, and ends the session', async () => {
    const phone = makePhone();
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ protocolVersion: 99 }));
    await settle();
    const frames = await phone.frames();
    expect(frames[0]).toMatchObject({ t: 'versionNotice', code: 'protocol-mismatch' });
    expect(phone.closedWith()).toBe('the protocol versions do not match');
  });

  it('tells a phone whose loader is too old, and ends the session', async () => {
    const phone = makePhone();
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ loaderVersion: '0' }));
    await settle();
    expect((await phone.frames())[0]).toMatchObject({ t: 'versionNotice', code: 'update-relay' });
    expect(phone.closedWith()).toBe('the loader is too old');
  });

  it('tells the phone when this build has no phone page', async () => {
    const phone = makePhone({ ui: { getBundle: async () => undefined } });
    await phone.handshake();
    await phone.session.onFrame(await phone.hello());
    await settle();
    expect((await phone.frames())[0]).toMatchObject({ t: 'versionNotice', code: 'update-extension' });
    expect(phone.closedWith()).toBe('this build has no phone UI');
  });

  it('ends the session when the phone page cannot be read', async () => {
    const phone = makePhone({
      ui: {
        getBundle: async () => {
          throw new Error('the disk is gone');
        },
      },
    });
    await phone.handshake();
    await phone.session.onFrame(await phone.hello());
    await settle();
    expect(phone.closedWith()).toBe("the phone page's UI could not be read");
  });

  it('takes nothing but the greeting before the phone has greeted', async () => {
    const phone = makePhone();
    await phone.handshake();
    await phone.session.onFrame(
      await phone.seal({ t: 'clientMessage', message: { type: 'sendPrompt', text: 'hi' } }),
    );
    await phone.session.onFrame(await phone.seal({ t: 'catchup' }));
    expect(phone.received).toHaveLength(0);
    expect(phone.catchups()).toBe(0);
  });

  it('does not answer a second greeting on the same connection', async () => {
    const phone = makePhone();
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    expect((await phone.frames()).map((f) => f['t'])).toEqual(['helloReply']);
  });
});

describe('DeviceSession — the room before the greeting', () => {
  it('does not send the room before the greeting has been answered', async () => {
    const phone = makePhone();
    await phone.handshake();
    expect(
      await phone.session.send({ t: 'hostMessage', message: { type: 'agentStatus', running: true } }),
    ).toBe(false);
    expect(await phone.session.send({ t: 'hostBatch', messages: [] })).toBe(false);
    expect(await phone.frames()).toEqual([]);
  });

  it('keeps a card for the greeting, and shows it right after the answer', async () => {
    const phone = makePhone();
    await phone.handshake();
    expect(await phone.session.send(card('q1'))).toBe(true);
    expect(await phone.frames()).toEqual([]);
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    const frames = await phone.frames();
    expect(frames.map((f) => f['t'])).toEqual(['helloReply', 'hostMessage']);
    expect((frames[1]?.['message'] as { id: string }).id).toBe('q1');
  });

  it('does not show a card that was withdrawn before the greeting', async () => {
    const phone = makePhone();
    await phone.handshake();
    await phone.session.send(card('q1'));
    await phone.session.send(cancel('q1'));
    // A card for the same question that arrives later is not shown either.
    await phone.session.send(card('q1'));
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    expect((await phone.frames()).map((f) => f['t'])).toEqual(['helloReply']);
  });

  it('gives back the room a withdrawn card took', async () => {
    // A card that is withdrawn frees what it weighed: card after card, each
    // withdrawn, must not fill the waiting room.
    const phone = makePhone();
    await phone.handshake();
    const heavy = 'x'.repeat(Math.floor(REMOTE_MAX_DEFERRED_BYTES / 3));
    for (let i = 0; i < 10; i++) {
      expect(await phone.session.send(card(`q${i}`, heavy))).toBe(true);
      await phone.session.send(cancel(`q${i}`));
    }
    expect(phone.closedWith()).toBeUndefined();
    expect(await phone.session.send(card('last', heavy))).toBe(true);
    expect(phone.closedWith()).toBeUndefined();
  });

  it('gives back the whole room when the session is replaced', async () => {
    const phone = makePhone();
    await phone.handshake();
    const heavy = 'x'.repeat(Math.floor(REMOTE_MAX_DEFERRED_BYTES / 2));
    await phone.session.send(card('q1', heavy));
    phone.session.reset();
    expect(await phone.session.send(card('q2', heavy))).toBe(true);
    expect(await phone.session.send(card('q3', heavy.slice(0, heavy.length - 1024)))).toBe(true);
    expect(phone.closedWith()).toBeUndefined();
  });

  it('gives back the whole room when the phone connects again', async () => {
    const phone = makePhone();
    await phone.handshake();
    const heavy = 'x'.repeat(Math.floor(REMOTE_MAX_DEFERRED_BYTES / 2));
    await phone.session.send(card('q1', heavy));
    await phone.handshake();
    expect(await phone.session.send(card('q2', heavy))).toBe(true);
    expect(await phone.session.send(card('q3', heavy.slice(0, heavy.length - 1024)))).toBe(true);
    expect(phone.closedWith()).toBeUndefined();
  });

  it('does not forget a withdrawal, however many there are', async () => {
    // Forgetting a withdrawn id would let its card be shown after all: a
    // phone with more withdrawals waiting than the host remembers has its
    // connection closed instead.
    const phone = makePhone();
    await phone.handshake();
    for (let i = 0; i < REMOTE_MAX_WITHDRAWN_CARDS; i++) {
      expect(await phone.session.send(cancel(`q${i}`))).toBe(true);
    }
    expect(phone.closedWith()).toBeUndefined();
    // The oldest card arrives late: it is not shown.
    expect(await phone.session.send(card('q0'))).toBe(true);
    // One withdrawal more than the host remembers ends the connection.
    expect(await phone.session.send(cancel('one-too-many'))).toBe(false);
    expect(phone.closedWith()).toBe('too many question cards were withdrawn');
  });

  it('withdraws every waiting copy of a card', async () => {
    const phone = makePhone();
    await phone.handshake();
    await phone.session.send(card('q1'));
    await phone.session.send(card('q1'));
    await phone.session.send(card('q2'));
    await phone.session.send(cancel('q1'));
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    const frames = await phone.frames();
    expect(frames.map((f) => f['t'])).toEqual(['helloReply', 'hostMessage']);
    expect((frames[1]?.['message'] as { id: string }).id).toBe('q2');
  });

  it('closes the session when too many cards are waiting', async () => {
    const phone = makePhone();
    await phone.handshake();
    for (let i = 0; i < REMOTE_MAX_DEFERRED_CARDS; i++) {
      expect(await phone.session.send(card(`q${i}`))).toBe(true);
    }
    expect(await phone.session.send(card('one-too-many'))).toBe(false);
    expect(phone.closedWith()).toBe('too many question cards are waiting');
  });
});

describe('DeviceSession — a new connection', () => {
  it('starts the counters again, and the greeting with them', async () => {
    const phone = makePhone();
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    expect(phone.handshakes()).toBe(1);
    await phone.handshake();
    expect(phone.handshakes()).toBe(2);
    expect(phone.session.greeted).toBe(false);
    // The phone's counter starts at zero again, and so does the host's.
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    expect((await phone.frames()).map((f) => f['t'])).toEqual(['helloReply']);
  });

  it('does not send a message queued for the old connection under the new key', async () => {
    const phone = makePhone();
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    // A send and a new handshake at the same moment: the send belongs to the
    // old connection, whichever finishes first.
    const late = phone.session.send({ t: 'hostMessage', message: { type: 'agentStatus', running: true } });
    await Promise.all([late, phone.handshake()]);
    // The new connection's frames are its own: every one of them opens under
    // the new key, counted from zero, and none of them is the old message.
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    expect((await phone.frames()).map((f) => f['t'])).toEqual(['helloReply']);
  });
});

describe('DeviceSession — failures', () => {
  it('ends the session when a frame to the phone cannot be sent', async () => {
    const phone = makePhone();
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    phone.failSends();
    expect(
      await phone.session.send({ t: 'hostMessage', message: { type: 'agentStatus', running: true } }),
    ).toBe(false);
    expect(phone.closedWith()).toBe('a message to the phone could not be sent');
    expect(phone.session.established).toBe(false);
  });

  it('ends the session when the handshake answer cannot be sent', async () => {
    const phone = makePhone();
    phone.failSends();
    await expect(phone.handshake()).rejects.toThrow();
    expect(phone.closedWith()).toBe('the relay connection is down');
  });

  it('refuses a handshake that names another device', async () => {
    const phone = makePhone();
    await phone.session.onFrame(
      base64Encode(
        utf8(JSON.stringify({ v: 1, device: 'someone-else', nD: base64Encode(new Uint8Array(16).fill(1)) })),
      ),
    );
    expect(phone.sent).toHaveLength(0);
    expect(phone.session.established).toBe(false);
  });

  it('handles nothing after it was closed', async () => {
    const phone = makePhone();
    await phone.handshake();
    const hello = await phone.hello();
    phone.session.close('gone');
    await phone.session.onFrame(hello);
    expect(await phone.frames()).toEqual([]);
  });
});

describe('DeviceSession — the barriers', () => {
  /**
   * A crypto whose next seal waits for the test: `hold()` makes the **next**
   * seal wait — and fail, when asked — and `release()` lets it finish. The
   * seals after it go through, so a handshake can happen while it waits.
   */
  function heldCrypto() {
    let gate: Promise<void> | undefined;
    let open: (() => void) | undefined;
    let fail = false;
    let pending = 0;
    let waiting = 0;
    const subtle = webcrypto.subtle;
    const held: RemoteCrypto = {
      getRandomValues: <T extends ArrayBufferView>(array: T): T =>
        (webcrypto.getRandomValues as unknown as (a: T) => T)(array),
      subtle: new Proxy(subtle, {
        get(target, prop) {
          if (prop === 'encrypt') {
            return async (...args: unknown[]) => {
              if (pending > 0 && gate) {
                pending -= 1;
                waiting += 1;
                const failing = fail;
                await gate;
                if (failing) throw new Error('the seal failed');
              }
              return (target.encrypt as (...a: unknown[]) => Promise<ArrayBuffer>).apply(target, args);
            };
          }
          const value = Reflect.get(target, prop) as unknown;
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      }) as unknown as RemoteCrypto['subtle'],
    };
    return {
      crypto: held,
      hold: (options: { fail?: boolean } = {}) => {
        fail = options.fail === true;
        pending = 1;
        gate = new Promise<void>((resolve) => {
          open = resolve;
        });
      },
      release: () => {
        open?.();
      },
      waiting: () => waiting,
    };
  }

  it('does not send a card that was being sealed when the session was replaced', async () => {
    const held = heldCrypto();
    const phone = makePhone({ crypto: held.crypto });
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    const before = phone.sent.length;
    held.hold();
    const sending = phone.session.send(card('q-old'));
    // The card is being sealed when the session is replaced.
    while (held.waiting() === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    phone.session.reset();
    held.release();
    expect(await sending).toBe(false);
    // Nothing went out after the reset.
    expect(phone.sent.length).toBe(before);
    // The frame's counter was spent: the connection cannot go on, and the
    // phone starts a new one.
    expect(phone.closedWith()).toBe('the conversation was replaced while a frame was sealed');
    expect(phone.session.established).toBe(false);
  });

  it('does not send the rest of a message in parts after the session was replaced', async () => {
    const held = heldCrypto();
    const phone = makePhone({ crypto: held.crypto });
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    const before = phone.sent.length;
    held.hold();
    // A transcript larger than a frame travels in parts.
    const sending = phone.session.send({
      t: 'hostMessage',
      message: { type: 'sessionMessages', messages: [{ role: 'user', content: 'x'.repeat(1_200_000) }] },
    });
    while (held.waiting() === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    phone.session.reset();
    held.release();
    expect(await sending).toBe(false);
    expect(phone.sent.length).toBe(before);
  });

  it('does not let a seal of the old connection end the new one', async () => {
    // A seal is under way when the phone connects again; the seal then
    // fails. The new connection's key and counters are its own, and it
    // goes on.
    const held = heldCrypto();
    const phone = makePhone({ crypto: held.crypto });
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    held.hold({ fail: true });
    const sending = phone.session.send({ t: 'hostMessage', message: { type: 'agentStatus', running: true } });
    while (held.waiting() === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    // The phone connects again while the old seal waits: the handshake's
    // own seal goes through, and the new connection is established.
    await phone.handshake();
    expect(phone.session.established).toBe(true);
    // Now the old seal fails.
    held.release();
    expect(await sending).toBe(false);
    expect(phone.closedWith()).toBeUndefined();
    expect(phone.session.established).toBe(true);
    // And the new connection works.
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    expect((await phone.frames()).map((f) => f['t'])).toEqual(['helloReply']);
  });

  it('does not send a frame whose seal ended after the phone connected again', async () => {
    // A message to the phone is being sealed when the phone connects again,
    // and the seal then succeeds. The frame was sealed under the old key and
    // counter: it must not go out on the new connection, and the new
    // connection goes on (§5.3).
    const held = heldCrypto();
    const phone = makePhone({ crypto: held.crypto });
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    held.hold();
    const sending = phone.session.send({ t: 'hostMessage', message: { type: 'agentStatus', running: true } });
    while (held.waiting() === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    // The phone connects again while the seal waits: the handshake's own
    // seal goes through.
    await phone.handshake();
    const answered = phone.sent.length;
    held.release();
    expect(await sending).toBe(false);
    // Nothing went out after the new connection's answer.
    expect(phone.sent.length).toBe(answered);
    expect(phone.closedWith()).toBeUndefined();
    expect(phone.session.established).toBe(true);
    // And the new connection works, its counter starting at zero.
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    expect((await phone.frames()).map((f) => f['t'])).toEqual(['helloReply']);
  });

  it('lets a greeting\'s frames go before a handshake that arrives meanwhile', async () => {
    // The phone's frames are handled one at a time: a handshake that
    // arrives while the greeting is being answered waits for it. The answer
    // and the bundle go out under the old key **before** the new
    // connection's answer — never after it (§5.3).
    const held = heldCrypto();
    const phone = makePhone({ crypto: held.crypto });
    await phone.handshake();
    const oldKey = phone.key();
    if (!oldKey) throw new Error('the phone has not shaken hands');
    const before = phone.sent.length;
    held.hold();
    // The phone lacks the bundle, so the greeting is answered in two frames.
    const greeting = phone.session.onFrame(await phone.hello());
    while (held.waiting() === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    // The phone connects again while the answer to its greeting is sealed.
    const reconnect = phone.handshake();
    await settle();
    // The handshake waits for the greeting: nothing has gone out yet.
    expect(phone.sent.length).toBe(before);
    held.release();
    await Promise.all([greeting, reconnect]);
    // The old connection's two frames, then the new connection's answer.
    expect(phone.sent.length).toBe(before + 3);
    const opened: string[] = [];
    for (let i = 0; i < 2; i++) {
      const plaintext = await openFrame(
        crypto,
        oldKey,
        i,
        DIRECTION_HOST_TO_DEVICE,
        frameAad(ROOM, DEVICE),
        base64Decode(phone.sent[before + i]!),
      );
      opened.push((JSON.parse(fromUtf8(plaintext)) as { t: string }).t);
    }
    expect(opened).toEqual(['helloReply', 'bundle']);
    const answer = parseRemoteHandshakeMessage(
      JSON.parse(fromUtf8(base64Decode(phone.sent[before + 2]!))),
    );
    expect(answer.ok && 'nH' in answer.message).toBe(true);
    // Nothing of the old connection follows the new answer, and the new
    // connection has to greet the host itself.
    expect(await phone.frames()).toEqual([]);
    expect(phone.session.greeted).toBe(false);
    expect(phone.closedWith()).toBeUndefined();
  });

  it('does not take the greeting for answered when its answer did not leave', async () => {
    const phone = makePhone();
    await phone.handshake();
    // The relay connection goes down before the answer leaves.
    phone.failSends();
    await phone.session.onFrame(await phone.hello({ cachedUi: BUNDLE.hash }));
    await settle();
    expect(phone.session.established).toBe(false);
    expect(phone.closedWith()).toBeDefined();
    // A card offered now is not taken: the session is over.
    expect(await phone.session.send(card('q1'))).toBe(false);
  });

  it('ends the connection when the phone\'s UI cannot be sent', async () => {
    // The answer leaves, the bundle does not: the phone has nothing to show
    // the room in, and the room must not follow.
    const phone = makePhone();
    await phone.handshake();
    // The greeting's answer leaves; the bundle's frame does not.
    phone.failAfter(1);
    await phone.session.onFrame(await phone.hello());
    await settle();
    expect(phone.session.established).toBe(false);
    expect(await phone.session.send(card('q1'))).toBe(false);
  });
});

describe('DeviceSession — push and visibility (stage 6)', () => {
  it('says whether the page is on screen at the greeting, and at every change', async () => {
    const seen: boolean[] = [];
    const phone = makePhone({
      events: { onVisibility: (visible) => seen.push(visible) },
    });
    await phone.handshake();
    await phone.session.onFrame(await phone.hello({ visible: true }));
    await phone.session.onFrame(await phone.seal({ t: 'visibility', visible: false }));
    expect(seen).toEqual([true, false]);
    expect(phone.session.visible).toBe(false);
  });

  it("hands the phone's push messages on, with the key it subscribed with", async () => {
    const heard: unknown[] = [];
    const phone = makePhone({
      events: {
        onPushQuery: () => heard.push('query'),
        onPushSubscribe: (subscription, key) => heard.push({ subscription, key }),
        onPushUnsubscribe: (endpoint) => heard.push({ endpoint }),
      },
    });
    await phone.handshake();
    await phone.session.onFrame(await phone.hello());
    await phone.session.onFrame(await phone.seal({ t: 'pushQuery' }));
    await phone.session.onFrame(
      await phone.seal({ t: 'pushSubscribe', subscription: { endpoint: 'e' }, vapidPublicKey: 'BKey' }),
    );
    await phone.session.onFrame(await phone.seal({ t: 'pushUnsubscribe', endpoint: 'e' }));
    expect(heard).toEqual(['query', { subscription: { endpoint: 'e' }, key: 'BKey' }, { endpoint: 'e' }]);
  });

  it("hands the phone's request numbers on", async () => {
    const heard: unknown[] = [];
    const phone = makePhone({
      events: {
        onPushQuery: (ref) => heard.push(['query', ref]),
        onPushSubscribe: (_s, _k, ref) => heard.push(['subscribe', ref]),
        onPushUnsubscribe: (endpoint, ref) => heard.push(['unsubscribe', endpoint, ref]),
      },
    });
    await phone.handshake();
    await phone.session.onFrame(await phone.hello());
    await phone.session.onFrame(await phone.seal({ t: 'pushQuery', ref: 1 }));
    await phone.session.onFrame(
      await phone.seal({ t: 'pushSubscribe', subscription: {}, vapidPublicKey: 'B', ref: 2 }),
    );
    await phone.session.onFrame(await phone.seal({ t: 'pushUnsubscribe', ref: 3 }));
    expect(heard).toEqual([
      ['query', 1],
      ['subscribe', 2],
      ['unsubscribe', undefined, 3],
    ]);
  });

  it('takes no push message before the greeting', async () => {
    const heard: string[] = [];
    const phone = makePhone({ events: { onPushQuery: () => heard.push('query') } });
    await phone.handshake();
    await phone.session.onFrame(await phone.seal({ t: 'pushQuery' }));
    expect(heard).toEqual([]);
  });
});
