/**
 * What Wingman hands the Sqowe remote kit — Wingman's own part of Remote
 * Control.
 *
 * The kit (`@sqowe/remote-protocol/host`) runs the relay connection, the
 * phones' sessions and the push notifications for whatever app uses it. The
 * words, and what the app's messages mean, stay with the app
 * (docs/design/remote-kit-adoption.md §2):
 *
 * - the app's name, as the phone's notices say it;
 * - what a push notification says, and the VAPID subject to fall back on;
 * - which of Wingman's host messages are question cards.
 *
 * The words are the ones Wingman used before the kit, so that nothing the
 * user sees changes.
 */

import type { PushWording, QuestionCardClassifier } from '@sqowe/remote-protocol/host';
import type { UiDialogCancelMessage, UiDialogMessage } from '../shared/messages';

/**
 * Wingman's name in the phone's notices — "Update Wingman on the computer."
 * — and in the title of a push notification.
 */
export const WINGMAN_APP_NAME = 'Wingman';

/**
 * What Wingman's push notifications say (design doc §9): `Wingman · <room>`,
 * and what happened — never the command or the question.
 */
export const WINGMAN_PUSH_WORDING: PushWording = {
  appName: WINGMAN_APP_NAME,
  questionBody: 'Needs an answer',
  finishedBody: 'Finished',
  // The VAPID subject when the relay's own address cannot be one — Apple's
  // push service refuses a subject on `localhost`: the project's page.
  fallbackSubject: 'https://github.com/sqowe/wingman',
};

/** The message that asks a question pi waits on. */
const QUESTION_CARD: UiDialogMessage['type'] = 'uiDialog';

/** The message that takes a question away: it was answered elsewhere. */
const QUESTION_WITHDRAWAL: UiDialogCancelMessage['type'] = 'uiDialogCancel';

/**
 * Wingman's question cards.
 *
 * A `uiDialog` is a question pi waits on: the phone may be shown it before
 * it has greeted the window (§6.3). A `uiDialogCancel` withdraws it — the
 * question was answered on another surface (§7.2). Both carry the question's
 * id; the kit keeps it only when it is a non-empty string.
 */
export const wingmanQuestionCards: QuestionCardClassifier = (payload) => {
  if (!payload || typeof payload !== 'object') return undefined;
  const { type, id } = payload as { type?: unknown; id?: unknown };
  if (type === QUESTION_CARD) return { kind: 'card', id };
  if (type === QUESTION_WITHDRAWAL) return { kind: 'withdrawal', id };
  return undefined;
};
