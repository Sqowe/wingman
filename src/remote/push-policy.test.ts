/**
 * When a push goes out, and what it says: only while nobody is looking,
 * generic text, Declarative Web Push, one topic per room and kind.
 */

import { describe, it, expect } from 'vitest';
import {
  buildPushNotice,
  decidePush,
  pushTopic,
  roomPageUrl,
  vapidSubject,
  PUSH_DEFAULT_TTL_SECONDS,
  PUSH_FALLBACK_SUBJECT,
  PUSH_MAX_TTL_SECONDS,
  type PushSituation,
} from './push-policy';

const NOW = 1_800_000_000_000;

function situation(over: Partial<PushSituation> = {}): PushSituation {
  return {
    kind: 'question',
    windowFocused: false,
    phoneVisible: false,
    notifyOnFinish: true,
    now: NOW,
    ...over,
  };
}

describe('decidePush', () => {
  it('sends a question with high urgency and the default TTL', () => {
    expect(decidePush(situation())).toEqual({
      send: true,
      ttlSeconds: PUSH_DEFAULT_TTL_SECONDS,
      urgency: 'high',
    });
  });

  it('keeps a question for the time it has left', () => {
    expect(decidePush(situation({ expiresAt: NOW + 90_500 }))).toMatchObject({ ttlSeconds: 91 });
    expect(decidePush(situation({ expiresAt: NOW + 10 * PUSH_MAX_TTL_SECONDS * 1000 }))).toMatchObject({
      ttlSeconds: PUSH_MAX_TTL_SECONDS,
    });
  });

  it('does not send a question that has run out', () => {
    expect(decidePush(situation({ expiresAt: NOW - 1 }))).toEqual({
      send: false,
      reason: 'the question has run out',
    });
  });

  it('sends nothing while the VS Code window has the focus', () => {
    expect(decidePush(situation({ windowFocused: true })).send).toBe(false);
    expect(decidePush(situation({ kind: 'finished', windowFocused: true })).send).toBe(false);
  });

  it('sends nothing while a phone has the page on screen', () => {
    expect(decidePush(situation({ phoneVisible: true })).send).toBe(false);
  });

  it('sends a finished run with normal urgency — only when notifyOnFinish is on', () => {
    expect(decidePush(situation({ kind: 'finished' }))).toEqual({
      send: true,
      ttlSeconds: PUSH_DEFAULT_TTL_SECONDS,
      urgency: 'normal',
    });
    expect(decidePush(situation({ kind: 'finished', notifyOnFinish: false })).send).toBe(false);
    // The setting is about a finished run; a question goes out regardless.
    expect(decidePush(situation({ notifyOnFinish: false })).send).toBe(true);
  });
});

describe('buildPushNotice', () => {
  it('is Declarative Web Push, generic, and opens the room on the relay', () => {
    const notice = buildPushNotice({
      kind: 'question',
      room: 'room-1',
      roomName: 'my-project',
      relayBase: 'https://relay.example.com/base',
    });
    expect(JSON.parse(notice.payload)).toEqual({
      web_push: 8030,
      notification: {
        title: 'Wingman · my-project',
        body: 'Needs an answer',
        navigate: 'https://relay.example.com/#room=room-1',
        tag: notice.topic,
        lang: 'en',
        dir: 'ltr',
      },
    });
    expect(notice.topic).toBe(pushTopic('room-1', 'question'));
  });

  it('says a run finished', () => {
    const notice = buildPushNotice({ kind: 'finished', room: 'r', relayBase: 'https://relay.example.com' });
    const parsed = JSON.parse(notice.payload) as { notification: { title: string; body: string } };
    expect(parsed.notification.title).toBe('Wingman');
    expect(parsed.notification.body).toBe('Finished');
  });

  it("keeps a folder's name to one short line, without direction marks", () => {
    const notice = buildPushNotice({
      kind: 'question',
      room: 'r',
      roomName: `evil\u202Egnp.exe\nsecond line ${'x'.repeat(200)}`,
      relayBase: 'https://relay.example.com',
    });
    const title = (JSON.parse(notice.payload) as { notification: { title: string } }).notification.title;
    expect(title).not.toMatch(/[\u202E\n]/);
    expect(title.startsWith('Wingman · evil gnp.exe second line')).toBe(true);
    expect(Array.from(title.slice('Wingman · '.length)).length).toBe(60);
    expect(title.endsWith('…')).toBe(true);
  });
});

describe('pushTopic', () => {
  it('is 32 characters of base64url for any room id — the most a Topic may be', () => {
    const topic = pushTopic('r'.repeat(128), 'question');
    expect(topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it('differs by room and by kind, so one replaces only its own', () => {
    expect(pushTopic('a', 'question')).not.toBe(pushTopic('b', 'question'));
    expect(pushTopic('a', 'question')).not.toBe(pushTopic('a', 'finished'));
    expect(pushTopic('a', 'question')).toBe(pushTopic('a', 'question'));
  });
});

describe('roomPageUrl', () => {
  it('names the room in the fragment, encoded', () => {
    expect(roomPageUrl('https://relay.example.com', 'a b&c')).toBe(
      'https://relay.example.com/#room=a%20b%26c',
    );
  });
});

describe('vapidSubject', () => {
  it("is the relay's https origin", () => {
    expect(vapidSubject('https://relay.example.com/sub')).toBe('https://relay.example.com');
  });

  it('falls back to the project page for a relay on this computer — Apple refuses localhost', () => {
    expect(vapidSubject('http://localhost:8787')).toBe(PUSH_FALLBACK_SUBJECT);
    expect(vapidSubject('http://127.0.0.1:8787')).toBe(PUSH_FALLBACK_SUBJECT);
    expect(vapidSubject('https://localhost')).toBe(PUSH_FALLBACK_SUBJECT);
    expect(vapidSubject('')).toBe(PUSH_FALLBACK_SUBJECT);
  });
});
