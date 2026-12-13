/**
 * The phone page — the chat of one window, with the phone's own frame
 * around it.
 *
 * The chat is the panel's own app (`App.tsx`), unchanged: the phone build
 * swaps its channel (`remoteApi.ts`) and hides what only VS Code can do. The
 * frame is the phone's: a bar with the window's name and the connection,
 * and the list of the computer's windows — with the questions each one is
 * waiting on, so that a window that needs an answer is seen from any other
 * (design doc §5.4, §6.3).
 *
 * Opening another window starts the page again on it (`loader-api` of
 * `@sqowe/remote-protocol`): the page is then that window's from the start,
 * its UI included.
 *
 * The list of windows also holds the phone's notifications (§9): one switch
 * for the computer, not one per window — the computer's windows share the
 * phone's subscription. The push client is the kit's (`remote-push-client`
 * of `@sqowe/remote-protocol`); it says what went wrong as a code, and the
 * words are Wingman's, here.
 *
 * A loader of version 2 keeps the phone paired with several computers, and
 * runs one computer's UI at a time. While this one's runs, the list offers
 * the others — with the questions waiting on them, which their hosts tell
 * the loader — and the loader's own list of computers, where another one is
 * opened or paired (docs/design/remote-kit-adoption.md §4). It offers that
 * list even when this is the only computer: the loader opens a single
 * pairing straight into its UI and shows no controls of its own over it, so
 * from here is the only way to its "Pair another computer" — on an iPhone a
 * pairing link opened in Safari does not reach the Home Screen app.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  loaderApi,
  PushController,
  type DeviceClientState,
  type LoaderMachine,
  type PushMessage,
  type PushPlatform,
  type PushUnavailableReason,
  type PushView,
  type RoomInfo,
  type WingmanLoaderApi,
} from '@sqowe/remote-protocol';
import App from '../App';
import { onQuestionsChanged, openQuestions } from './remoteApi';
import './remote.css';

export function RemoteApp({ pushPlatform }: { pushPlatform?: PushPlatform } = {}) {
  const loader = useMemo(() => loaderApi(), []);
  if (!loader) {
    return <p className="phone-missing">This page runs inside the Wingman page of your relay.</p>;
  }
  return <PhoneFrame loader={loader} pushPlatform={pushPlatform} />;
}

function PhoneFrame({
  loader,
  pushPlatform,
}: {
  loader: WingmanLoaderApi;
  pushPlatform?: PushPlatform;
}) {
  const [rooms, setRooms] = useState<readonly RoomInfo[]>(() => loader.rooms());
  const [connection, setConnection] = useState<DeviceClientState>(() => loader.connection());
  const [questions, setQuestions] = useState<ReadonlyMap<string, number>>(() => openQuestions());
  const [listOpen, setListOpen] = useState(false);
  const open = loader.openRoomId();
  const push = usePush(loader, pushPlatform);
  const others = useOtherComputers(loader);

  useEffect(() => {
    const stopRooms = loader.onRooms((next) => setRooms(next.slice()));
    const stopConnection = loader.onConnection((next) => setConnection(next));
    const stopQuestions = onQuestionsChanged(() => setQuestions(openQuestions()));
    // What changed between the first render and the listeners.
    setRooms(loader.rooms());
    setConnection(loader.connection());
    setQuestions(openQuestions());
    return () => {
      stopRooms();
      stopConnection();
      stopQuestions();
    };
  }, [loader]);

  const openInfo = rooms.find((room) => room.room === open);
  // The questions of the windows that are listed — and not the open one.
  const elsewhere = rooms.reduce(
    (sum, info) => (info.room === open ? sum : sum + (questions.get(info.room) ?? 0)),
    0,
  );
  // The questions waiting on the other computers, as their hosts said.
  const away = others.reduce((sum, machine) => sum + machine.waiting, 0);
  const waitingElsewhere = elsewhere + away;
  const showList = open === undefined || listOpen;
  const roomGone = open !== undefined && connection.kind === 'online' && openInfo === undefined;
  // The way to the loader's list of computers — a loader of version 2 has one.
  const openMachine = loader.apiVersion >= 2 ? loader.openMachine?.bind(loader) : undefined;

  return (
    <div className="phone">
      <header className="phone-bar">
        {open !== undefined ? (
          <button
            type="button"
            className="phone-bar__windows"
            aria-label={listOpen ? 'Back to the chat' : 'Windows'}
            aria-expanded={listOpen}
            onClick={() => setListOpen((value) => !value)}
          >
            {listOpen ? '←' : '☰'}
            {!listOpen && waitingElsewhere > 0 && (
              <span className="phone-badge" aria-label={elsewhereLabel(elsewhere, away)}>
                {waitingElsewhere}
              </span>
            )}
          </button>
        ) : null}
        <h1 className="phone-bar__title">
          {showList ? 'Windows' : (openInfo?.name ?? 'Wingman')}
        </h1>
        <ConnectionLabel state={connection} />
      </header>

      {roomGone && !listOpen && (
        <div className="phone-banner" role="status">
          This VS Code window has closed.{' '}
          <button type="button" className="phone-link" onClick={() => setListOpen(true)}>
            Show the windows
          </button>
        </div>
      )}
      {openInfo?.state === 'failed' && !listOpen && (
        <div className="phone-banner phone-banner--error" role="alert">
          {openInfo.problem?.message ?? 'This window cannot be reached.'}
        </div>
      )}

      <main className="phone-body">
        {open !== undefined && (
          <div className="phone-room" hidden={showList}>
            <App />
          </div>
        )}
        {showList && (
          <RoomList
            rooms={rooms}
            open={open}
            questions={questions}
            onOpen={(room) => {
              if (room === open) setListOpen(false);
              else loader.openRoom(room);
            }}
            push={push}
            {...(openMachine
              ? { otherComputers: { machines: others, onOpen: () => openMachine(undefined) } }
              : {})}
            onForget={() => {
              if (
                window.confirm(
                  'Forget this computer? This phone will have to be paired again to use it.',
                )
              ) {
                void loader.forget();
              }
            }}
          />
        )}
      </main>
    </div>
  );
}

/** The phone's notifications: the controller, and what it shows. */
function usePush(
  loader: WingmanLoaderApi,
  platform: PushPlatform | undefined,
): { view: PushView; controller: PushController } {
  const controller = useMemo(() => new PushController(loader, platform), [loader, platform]);
  const [view, setView] = useState<PushView>(() => controller.view());
  useEffect(() => {
    const stop = controller.onChange(() => setView(controller.view()));
    controller.start();
    setView(controller.view());
    return () => {
      stop();
      controller.stop();
    };
  }, [controller]);
  return { view, controller };
}

/**
 * The other computers the phone is paired with — a loader of version 2
 * keeps them; an older one has only this one.
 */
function useOtherComputers(loader: WingmanLoaderApi): readonly LoaderMachine[] {
  const read = (): readonly LoaderMachine[] =>
    loader.apiVersion >= 2 && loader.machines
      ? loader.machines().filter((machine) => !machine.open)
      : [];
  const [others, setOthers] = useState(read);
  useEffect(() => {
    if (loader.apiVersion < 2 || !loader.onMachines) return undefined;
    const stop = loader.onMachines((machines) =>
      setOthers(machines.filter((machine) => !machine.open)),
    );
    // What changed between the first render and the listener.
    setOthers(read());
    return stop;
    // `read` reads only the loader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loader]);
  return others;
}

/** What the bar's badge counts: the other windows' questions, and the other computers'. */
function elsewhereLabel(windows: number, computers: number): string {
  const total = windows + computers;
  if (computers === 0) return `${total} questions in other windows`;
  if (windows === 0) return `${total} questions on other computers`;
  return `${total} questions in other windows and on other computers`;
}

/** A computer as the phone's page names it — a pairing without names is Wingman's. */
function computerLabel(machine: LoaderMachine): string {
  const app = machine.appName ?? 'Sqowe Wingman';
  return machine.computerName ? `${app} — ${machine.computerName}` : app;
}

/** The connection, in a word. */
function ConnectionLabel({ state }: { state: DeviceClientState }) {
  const [label, tone] =
    state.kind === 'online'
      ? ['Connected', 'ok']
      : state.kind === 'connecting'
        ? ['Connecting…', 'busy']
        : state.kind === 'reconnecting'
          ? ['Reconnecting…', 'busy']
          : state.kind === 'offline'
            ? ['Computer offline', 'off']
            : ['Disconnected', 'off'];
  return (
    <span className={`phone-connection phone-connection--${tone}`} role="status">
      <span className="phone-connection__dot" aria-hidden="true" />
      {label}
    </span>
  );
}

/** The computer's windows. */
export function RoomList({
  rooms,
  open,
  questions,
  push,
  otherComputers,
  onOpen,
  onForget,
}: {
  rooms: readonly RoomInfo[];
  open: string | undefined;
  questions: ReadonlyMap<string, number>;
  push?: { view: PushView; controller: PushController };
  /**
   * The other paired computers — none when this is the only one — and the way
   * to the loader's list of computers.
   */
  otherComputers?: { machines: readonly LoaderMachine[]; onOpen: () => void };
  onOpen: (room: string) => void;
  onForget: () => void;
}) {
  return (
    <section className="phone-rooms" aria-label="Windows">
      {rooms.length === 0 ? (
        <p className="phone-rooms__empty">
          No VS Code window is connected. Start Remote Control in VS Code — the window appears
          here by itself.
        </p>
      ) : (
        <ul className="phone-rooms__list">
          {rooms.map((room) => {
            const count = questions.get(room.room) ?? 0;
            const usable = room.state === 'ready';
            return (
              <li key={room.room}>
                <button
                  type="button"
                  className={
                    'phone-room-item' + (room.room === open ? ' phone-room-item--open' : '')
                  }
                  disabled={!usable}
                  aria-current={room.room === open ? 'page' : undefined}
                  onClick={() => onOpen(room.room)}
                >
                  <span className="phone-room-item__name">{room.name ?? 'A VS Code window'}</span>
                  <span className="phone-room-item__detail">
                    {room.state === 'connecting'
                      ? 'Connecting…'
                      : room.state === 'failed'
                        ? (room.problem?.message ?? 'Cannot be reached.')
                        : room.room === open
                          ? 'Open'
                          : ''}
                  </span>
                  {count > 0 && (
                    <span className="phone-badge" aria-label={`${count} questions waiting`}>
                      {count}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {otherComputers && <OtherComputers {...otherComputers} />}
      {push && <PushSection view={push.view} controller={push.controller} />}
      <button type="button" className="phone-forget" onClick={onForget}>
        Forget this computer
      </button>
    </section>
  );
}

/**
 * The way to the loader's list of computers, where each one's state and
 * waiting questions are shown, another is opened — and another is paired.
 * With no other computer, that last is what it offers.
 */
function OtherComputers({
  machines,
  onOpen,
}: {
  machines: readonly LoaderMachine[];
  onOpen: () => void;
}) {
  const waiting = machines.reduce((sum, machine) => sum + machine.waiting, 0);
  const only = machines.length === 1 ? machines[0] : undefined;
  return (
    <button type="button" className="phone-room-item" onClick={onOpen}>
      <span className="phone-room-item__name">
        {machines.length === 0 ? 'Pair another computer' : 'Other computers'}
      </span>
      <span className="phone-room-item__detail">
        {machines.length === 0
          ? 'Opens the list of your computers'
          : only
            ? computerLabel(only)
            : `${machines.length} paired`}
      </span>
      {waiting > 0 && (
        <span className="phone-badge" aria-label={`${waiting} questions on other computers`}>
          {waiting}
        </span>
      )}
    </button>
  );
}

/** What the push client's codes say beside on or off — one sentence for each code. */
export const PUSH_MESSAGE_TEXT: Readonly<Record<PushMessage, string>> = {
  'not-ready': 'Not ready yet — try again in a moment.',
  'on-not-sent': 'Not sent — the phone is not connected to the computer.',
  'not-allowed': 'Notifications were not allowed.',
  'on-failed': 'Notifications could not be turned on.',
  'off-not-sent': 'Not sent — the phone is not connected to the computer. Try again.',
  'off-no-answer': 'The computer did not answer. Try again.',
  'off-failed': 'The computer could not turn notifications off. Try again.',
  refused: 'The computer did not take this phone\u2019s subscription.',
};

/** Why notifications are unavailable, worded — one sentence for each reason. */
export const PUSH_UNAVAILABLE_TEXT: Readonly<Record<PushUnavailableReason, string>> = {
  browser: 'This browser did not offer notifications to the page. Reload it to try again.',
  computer: 'The computer cannot send notifications right now.',
  'unsupported-service': "This browser's push service is not one Wingman sends to.",
};

/**
 * Notifications, for this phone and this computer.
 *
 * What a notification says is said too: the window and that it needs an
 * answer or finished — never the question or the command (§9).
 */
export function PushSection({ view, controller }: { view: PushView; controller: PushController }) {
  let body: JSX.Element;
  switch (view.kind) {
    case 'checking':
      body = <p className="phone-push__text">Checking notifications…</p>;
      break;
    case 'needs-home-screen':
      body = (
        <p className="phone-push__text">
          On an iPhone, notifications reach only the Home Screen app. Tap Share, then Add to Home
          Screen, and pair the phone in the app.
        </p>
      );
      break;
    case 'unsupported':
      body = <p className="phone-push__text">This browser cannot show notifications.</p>;
      break;
    case 'blocked':
      body = (
        <p className="phone-push__text">
          Notifications are blocked for this page. Allow them in the phone&apos;s settings.
        </p>
      );
      break;
    case 'unavailable':
      body = <p className="phone-push__text">{PUSH_UNAVAILABLE_TEXT[view.reason]}</p>;
      break;
    case 'busy':
      body = (
        <button type="button" className="phone-push__button" disabled>
          Just a moment…
        </button>
      );
      break;
    case 'on':
      body = (
        <>
          <p className="phone-push__text">
            On. While you are away from VS Code, this phone is told when the agent needs an
            answer, and when it finishes unless VS Code is set not to.
          </p>
          {view.message && (
            <p className="phone-push__text" role="alert">
              {PUSH_MESSAGE_TEXT[view.message]}
            </p>
          )}
          <button
            type="button"
            className="phone-push__button phone-push__button--secondary"
            onClick={() => void controller.turnOff()}
          >
            Turn off notifications
          </button>
        </>
      );
      break;
    case 'off':
      body = (
        <>
          <p className="phone-push__text">
            Be told when the agent needs an answer. A notification names the window, never what
            the agent asks.
          </p>
          {view.message && (
            <p className="phone-push__text" role="alert">
              {PUSH_MESSAGE_TEXT[view.message]}
            </p>
          )}
          <button
            type="button"
            className="phone-push__button"
            // The tap is what lets the browser ask: nothing waits before it.
            onClick={() => void controller.turnOn()}
          >
            Turn on notifications
          </button>
        </>
      );
      break;
  }
  return (
    <section className="phone-push" aria-label="Notifications">
      <h2 className="phone-push__title">Notifications</h2>
      {body}
    </section>
  );
}
