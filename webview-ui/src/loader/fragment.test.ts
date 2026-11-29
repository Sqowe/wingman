/**
 * A change of the page's fragment starts the page again — so that a tapped
 * notification that moves an open page to its room's address opens the room.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { restartOnFragmentChange } from './platform';

let stop: (() => void) | undefined;

afterEach(() => {
  stop?.();
  stop = undefined;
  history.replaceState(null, '', '/');
});

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('the fragment', () => {
  it('starts the page again when it changes — a notification moving the open page', async () => {
    const reload = vi.fn();
    stop = restartOnFragmentChange(window, reload);

    location.hash = '#room=r1';
    await settle();

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not start the page again for the loader's own rewrites of the address", async () => {
    const reload = vi.fn();
    stop = restartOnFragmentChange(window, reload);

    history.replaceState(null, '', '/#room=r2');
    history.replaceState(null, '', '/');
    await settle();

    expect(reload).not.toHaveBeenCalled();
  });
});
