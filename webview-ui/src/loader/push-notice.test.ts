// @vitest-environment node
/**
 * What a push message says, and where a tap on it may lead.
 */

import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  notificationTarget,
  openNotificationTarget,
  readPushNotice,
  type NoticeWindow,
} from './push-notice';

const ORIGIN = 'https://relay.test';

describe('a push message', () => {
  it('is read in the declarative format', () => {
    expect(
      readPushNotice({
        web_push: 8030,
        notification: {
          title: 'Wingman · app: needs an answer',
          body: 'Open to answer',
          navigate: `${ORIGIN}/#room=r1`,
          tag: 'r1-question',
        },
      }),
    ).toEqual({
      title: 'Wingman · app: needs an answer',
      body: 'Open to answer',
      navigate: `${ORIGIN}/#room=r1`,
      tag: 'r1-question',
    });
  });

  it('is read as a bare notification', () => {
    expect(readPushNotice({ title: 'Finished' })).toEqual({ title: 'Finished' });
  });

  it('shows nothing without a title', () => {
    expect(readPushNotice({ notification: { body: 'x' } })).toBeUndefined();
    expect(readPushNotice({ title: '  ' })).toBeUndefined();
    expect(readPushNotice(null)).toBeUndefined();
    expect(readPushNotice('text')).toBeUndefined();
    expect(readPushNotice([1])).toBeUndefined();
  });

  it('cuts what is too long to show', () => {
    const notice = readPushNotice({ title: 't'.repeat(500), body: 'b'.repeat(5000) });

    expect(notice?.title).toHaveLength(200);
    expect(notice?.body).toHaveLength(1000);
  });
});

describe('where a tap leads', () => {
  it('opens a page of this relay', () => {
    expect(notificationTarget(`${ORIGIN}/#room=r1`, ORIGIN)).toBe(`${ORIGIN}/#room=r1`);
    expect(notificationTarget('/#room=r1', ORIGIN)).toBe(`${ORIGIN}/#room=r1`);
  });

  it('never leads anywhere else', () => {
    expect(notificationTarget('https://elsewhere.test/', ORIGIN)).toBe(`${ORIGIN}/`);
    expect(notificationTarget('javascript:alert(1)', ORIGIN)).toBe(`${ORIGIN}/`);
    expect(notificationTarget('//elsewhere.test/x', ORIGIN)).toBe(`${ORIGIN}/`);
    expect(notificationTarget(undefined, ORIGIN)).toBe(`${ORIGIN}/`);
  });
});

describe('a tap on a notification', () => {
  const TARGET = `${ORIGIN}/#room=r1`;

  /** A page that is open, with how its focus and its move go. */
  function window(
    url: string,
    behaviour: { focus?: 'ok' | 'fails'; navigate?: 'ok' | 'fails' | 'null' } = {},
  ): NoticeWindow & { navigated: string[] } {
    const navigated: string[] = [];
    const self: NoticeWindow & { navigated: string[] } = {
      url,
      navigated,
      focus: async () => {
        if (behaviour.focus === 'fails') throw new Error('cannot focus');
        return self;
      },
      navigate: async (to) => {
        navigated.push(to);
        if (behaviour.navigate === 'fails') throw new Error('cannot navigate');
        if (behaviour.navigate === 'null') return null;
        return self;
      },
    };
    return self;
  }

  function clients(windows: NoticeWindow[]): {
    matchAll: () => Promise<NoticeWindow[]>;
    openWindow: Mock<[string], Promise<unknown>>;
  } {
    return {
      matchAll: async () => windows,
      openWindow: vi.fn<[string], Promise<unknown>>(async () => undefined),
    };
  }

  it('moves the open page to the room', async () => {
    const open = window(`${ORIGIN}/`);
    const all = clients([open]);

    await openNotificationTarget(all, ORIGIN, TARGET);

    expect(open.navigated).toEqual([TARGET]);
    expect(all.openWindow).not.toHaveBeenCalled();
  });

  it('opens a window when the open page cannot be moved', async () => {
    const all = clients([window(`${ORIGIN}/`, { navigate: 'fails' })]);

    await openNotificationTarget(all, ORIGIN, TARGET);

    expect(all.openWindow).toHaveBeenCalledWith(TARGET);
  });

  it('tries the next page when one cannot be moved or brought forward', async () => {
    const stuck = window(`${ORIGIN}/a`, { navigate: 'null' });
    const hidden = window(`${ORIGIN}/b`, { focus: 'fails' });
    const good = window(`${ORIGIN}/c`);
    const all = clients([stuck, hidden, good]);

    await openNotificationTarget(all, ORIGIN, TARGET);

    expect(good.navigated).toEqual([TARGET]);
    expect(all.openWindow).not.toHaveBeenCalled();
  });

  it("never moves another site's page, and opens a window instead", async () => {
    const other = window('https://elsewhere.test/');
    const all = clients([other]);

    await openNotificationTarget(all, ORIGIN, TARGET);

    expect(other.navigated).toEqual([]);
    expect(all.openWindow).toHaveBeenCalledWith(TARGET);
  });
});
