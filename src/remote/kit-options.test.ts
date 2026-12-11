/**
 * Tests for what Wingman hands the Sqowe remote kit.
 *
 * The kit's own tests cover how a notice is shaped and how the session treats
 * a card; these pin Wingman's part: the words a phone shows are the ones it
 * showed before the kit, and Wingman's question messages are the cards.
 */

import { hostname } from 'node:os';
import { describe, expect, it } from 'vitest';
import { buildPushNotice, vapidSubject } from '@sqowe/remote-protocol/host';
import {
  WINGMAN_APP_NAME,
  WINGMAN_PAIRING_APP_NAME,
  WINGMAN_PUSH_WORDING,
  wingmanComputerName,
  wingmanQuestionCards,
} from './kit-options';

/** The notification a push carries, as the phone's service worker reads it. */
function notificationOf(kind: 'question' | 'finished', roomName?: string): Record<string, unknown> {
  const notice = buildPushNotice({
    kind,
    room: 'room-1',
    ...(roomName !== undefined ? { roomName } : {}),
    relayBase: 'https://relay.example.com',
    wording: WINGMAN_PUSH_WORDING,
  });
  return (JSON.parse(notice.payload) as { notification: Record<string, unknown> }).notification;
}

describe("Wingman's push notifications", () => {
  it('name Wingman and the window, and say what happened', () => {
    expect(notificationOf('question', 'my-project')).toMatchObject({
      title: 'Wingman · my-project',
      body: 'Needs an answer',
      lang: 'en',
      dir: 'ltr',
    });
    expect(notificationOf('finished', 'my-project')).toMatchObject({
      title: 'Wingman · my-project',
      body: 'Finished',
    });
  });

  it('say Wingman alone when the window has no name', () => {
    expect(notificationOf('question').title).toBe('Wingman');
  });

  it("fall back to the project's page as the VAPID subject", () => {
    // A relay on this computer cannot be the subject: Apple refuses it.
    expect(vapidSubject('http://localhost:8080', WINGMAN_PUSH_WORDING.fallbackSubject)).toBe(
      'https://github.com/sqowe/wingman',
    );
    expect(vapidSubject('https://relay.example.com/base', WINGMAN_PUSH_WORDING.fallbackSubject)).toBe(
      'https://relay.example.com',
    );
  });

  it("use the app's name the phone's notices use", () => {
    expect(WINGMAN_PUSH_WORDING.appName).toBe(WINGMAN_APP_NAME);
    expect(WINGMAN_APP_NAME).toBe('Wingman');
  });
});

describe("Wingman's question cards", () => {
  it('are the dialogs pi waits on', () => {
    expect(
      wingmanQuestionCards({ type: 'uiDialog', id: 'q1', kind: 'select', question: '?', options: [] }),
    ).toEqual({ kind: 'card', id: 'q1' });
  });

  it('are withdrawn by the cancel of the same dialog', () => {
    expect(wingmanQuestionCards({ type: 'uiDialogCancel', id: 'q1', reason: 'answeredElsewhere' })).toEqual({
      kind: 'withdrawal',
      id: 'q1',
    });
  });

  it('hand over the id as it came, for the kit to check', () => {
    expect(wingmanQuestionCards({ type: 'uiDialog' })).toEqual({ kind: 'card', id: undefined });
    expect(wingmanQuestionCards({ type: 'uiDialogCancel', id: 7 })).toEqual({ kind: 'withdrawal', id: 7 });
  });

  it('are nothing else', () => {
    expect(wingmanQuestionCards({ type: 'uiStatus', key: 'k', text: 't' })).toBeUndefined();
    expect(wingmanQuestionCards({ type: 'assistantText', id: 'q1' })).toBeUndefined();
    expect(wingmanQuestionCards({})).toBeUndefined();
    expect(wingmanQuestionCards(null)).toBeUndefined();
    expect(wingmanQuestionCards('uiDialog')).toBeUndefined();
    expect(wingmanQuestionCards(undefined)).toBeUndefined();
  });
});

describe("Wingman's names in a pairing", () => {
  it('names the app as the phone already names a pairing made before the names', () => {
    expect(WINGMAN_PAIRING_APP_NAME).toBe('Sqowe Wingman');
  });

  it("names the computer by its network name, without the domain", () => {
    expect(wingmanComputerName(() => 'Mikhails-MacBook-Pro.local')).toBe('Mikhails-MacBook-Pro');
    expect(wingmanComputerName(() => 'build-box.office.example.com')).toBe('build-box');
    expect(wingmanComputerName(() => 'DESKTOP-ABC123')).toBe('DESKTOP-ABC123');
    expect(wingmanComputerName(() => '  laptop  ')).toBe('laptop');
  });

  it('keeps an address whole — its first part alone would be a number', () => {
    expect(wingmanComputerName(() => '192.168.1.20')).toBe('192.168.1.20');
  });

  it('gives no name when the computer has none', () => {
    expect(wingmanComputerName(() => '')).toBeUndefined();
    expect(wingmanComputerName(() => '   ')).toBeUndefined();
    expect(wingmanComputerName(() => '.local')).toBeUndefined();
    expect(
      wingmanComputerName(() => {
        throw new Error('no host name');
      }),
    ).toBeUndefined();
  });

  it("asks the computer for its name when it is not given one", () => {
    expect(wingmanComputerName()).toBe(wingmanComputerName(hostname));
  });
});
