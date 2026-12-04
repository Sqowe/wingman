/**
 * The phone's socket, in Node — for the tests that play the phone with its
 * real code (`remote-pair-client.ts`, `remote-device-client.ts`) against the
 * real host over the mock relay.
 *
 * The phone's code takes a factory over the platform's WebSocket; on the
 * phone that is the browser's, here it is the `ws` package's. Only text
 * reaches the phone's code, as on the phone.
 *
 * Not part of the extension: only the tests import it.
 */

import { WebSocket } from 'ws';
import type { PhoneSocket, PhoneSocketFactory } from '../shared/remote-phone-link';

/** A factory that remembers its sockets, so that a test can close them all. */
export interface TestPhoneSockets {
  connect: PhoneSocketFactory;
  /** How many connections were opened. */
  readonly opened: number;
  /** Close every socket that is still open. */
  closeAll(): void;
}

export function testPhoneSockets(): TestPhoneSockets {
  const sockets = new Set<WebSocket>();
  let opened = 0;
  const connect: PhoneSocketFactory = (url, handlers): PhoneSocket => {
    opened += 1;
    const socket = new WebSocket(url);
    sockets.add(socket);
    socket.on('open', () => handlers.onOpen());
    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (!isBinary) handlers.onMessage(data.toString('utf8'));
    });
    socket.on('close', (code: number, reason: Buffer) => {
      sockets.delete(socket);
      handlers.onClose(code, reason.toString('utf8'));
    });
    // An error is followed by a close, which is what the phone acts on.
    socket.on('error', () => undefined);
    return {
      send: (text) => {
        if (socket.readyState !== WebSocket.OPEN) return false;
        socket.send(text);
        return true;
      },
      close: (code, reason) => {
        if (socket.readyState === WebSocket.CLOSED) return;
        socket.close(code, reason);
      },
    };
  };
  return {
    connect,
    get opened() {
      return opened;
    },
    closeAll: () => {
      for (const socket of sockets) socket.terminate();
      sockets.clear();
    },
  };
}
