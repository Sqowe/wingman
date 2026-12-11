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
 * The list of windows also holds the phone's notifications (`push.ts`,
 * §9): one switch for the computer, not one per window — the computer's
 * windows share the phone's subscription.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  loaderApi,
  type DeviceClientState,
  type RoomInfo,
  type WingmanLoaderApi,
} from '@sqowe/remote-protocol';
import App from '../App';
import { onQuestionsChanged, openQuestions } from './remoteApi';
import { PushController, type PushPlatform, type PushView } from './push';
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
  const showList = open === undefined || listOpen;
  const roomGone = open !== undefined && connection.kind === 'online' && openInfo === undefined;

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
            {!listOpen && elsewhere > 0 && (
              <span className="phone-badge" aria-label={`${elsewhere} questions in other windows`}>
                {elsewhere}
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
  onOpen,
  onForget,
}: {
  rooms: readonly RoomInfo[];
  open: string | undefined;
  questions: ReadonlyMap<string, number>;
  push?: { view: PushView; controller: PushController };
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
      {push && <PushSection view={push.view} controller={push.controller} />}
      <button type="button" className="phone-forget" onClick={onForget}>
        Forget this computer
      </button>
    </section>
  );
}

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
      body = <p className="phone-push__text">{view.message}</p>;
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
          {view.message && <p className="phone-push__text" role="alert">{view.message}</p>}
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
          {view.message && <p className="phone-push__text" role="alert">{view.message}</p>}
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
