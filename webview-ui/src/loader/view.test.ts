/**
 * The loader's screens, in a page.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DomView, showFramed, showUnsupported } from './view';

function page(): { root: HTMLElement; app: HTMLElement; view: DomView } {
  const root = document.createElement('div');
  const app = document.createElement('div');
  document.body.append(root, app);
  return { root, app, view: new DomView(root, app) };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("the loader's screens", () => {
  it('hands the page to the UI when hidden', () => {
    const { root, app, view } = page();
    view.show({ kind: 'status', tone: 'progress', title: 'Connecting…' });
    expect(root.hidden).toBe(false);
    expect(app.hidden).toBe(true);

    view.show({ kind: 'hidden' });

    expect(root.hidden).toBe(true);
    expect(app.hidden).toBe(false);
  });

  it('takes a pasted link', () => {
    const { root, view } = page();
    const onLink = vi.fn();
    view.show({ kind: 'welcome', iosTab: false, onLink });

    const input = root.querySelector('input') as HTMLInputElement;
    input.value = 'https://relay.test/pair#m=m&s=s';
    root.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true }));

    expect(onLink).toHaveBeenCalledWith('https://relay.test/pair#m=m&s=s');
  });

  it('tells an iPhone in a Safari tab to pair from the Home Screen app', () => {
    const { root, view } = page();

    view.show({ kind: 'welcome', iosTab: true, onLink: () => undefined });

    expect(root.textContent).toContain('Add Wingman to your Home Screen first.');
  });

  it('refuses a name that could rearrange the approval, and pairs with a good one', () => {
    const { root, view } = page();
    const onPair = vi.fn();
    view.show({
      kind: 'name',
      name: 'iPhone Safari',
      replacing: false,
      iosTab: false,
      onPair,
      onCancel: () => undefined,
    });
    const input = root.querySelector('input') as HTMLInputElement;
    const form = root.querySelector('form') as HTMLFormElement;

    input.value = 'iPhone‮evil';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(onPair).not.toHaveBeenCalled();
    expect(root.querySelector('.loader-error')?.hasAttribute('hidden')).toBe(false);

    input.value = '  My phone  ';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(onPair).toHaveBeenCalledWith('My phone');
  });

  it('says what a paired phone can do while VS Code asks', () => {
    const { root, view } = page();

    view.show({ kind: 'waiting', step: 'waiting', onCancel: () => undefined });

    expect(root.textContent).toContain('including allowing commands to run on the computer');
  });

  it('runs the action of a status', () => {
    const { root, view } = page();
    const run = vi.fn();
    view.show({ kind: 'status', tone: 'error', title: 'Gone', action: { label: 'Pair again', run } });

    (root.querySelector('button') as HTMLButtonElement).click();

    expect(run).toHaveBeenCalled();
  });

  it('shows text as text, never as markup', () => {
    const { root, view } = page();

    view.show({ kind: 'status', tone: 'error', title: '<img src=x onerror=alert(1)>' });

    expect(root.querySelector('img[src="x"]')).toBeNull();
    expect(root.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  describe('the camera', () => {
    /** A camera whose permission prompt the test answers when it wants. */
    function deferredCamera(): {
      track: { stop: ReturnType<typeof vi.fn> };
      grant: () => void;
      restore: () => void;
    } {
      const track = { stop: vi.fn() };
      let grant!: () => void;
      const granted = new Promise<unknown>((resolve) => {
        grant = () => resolve({ getTracks: () => [track] });
      });
      const had = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
      Object.defineProperty(navigator, 'mediaDevices', {
        value: { getUserMedia: () => granted },
        configurable: true,
      });
      return {
        track,
        grant,
        restore: () => {
          if (had) Object.defineProperty(navigator, 'mediaDevices', had);
          else delete (navigator as { mediaDevices?: unknown }).mediaDevices;
        },
      };
    }

    async function settle(): Promise<void> {
      for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    }

    function scanButton(root: HTMLElement): HTMLButtonElement {
      return [...root.querySelectorAll('button')].find(
        (b) => b.textContent === 'Scan the code',
      ) as HTMLButtonElement;
    }

    it('lets the camera go when it is stopped while the permission is asked', async () => {
      const camera = deferredCamera();
      try {
        const { root, view } = page();
        const onLink = vi.fn();
        view.show({ kind: 'welcome', iosTab: false, onLink });
        scanButton(root).click();

        // Stopped before the user answered the permission prompt…
        const stop = [...root.querySelectorAll('button')].find(
          (b) => b.textContent === 'Stop the camera',
        ) as HTMLButtonElement;
        stop.click();
        // …and the permission comes after.
        camera.grant();
        await settle();

        expect(camera.track.stop).toHaveBeenCalled();
        expect(root.querySelector('video')).toBeNull();
        expect(onLink).not.toHaveBeenCalled();
      } finally {
        camera.restore();
      }
    });

    it('lets the camera go when the screen changes while the permission is asked', async () => {
      const camera = deferredCamera();
      try {
        const { root, view } = page();
        view.show({ kind: 'welcome', iosTab: false, onLink: () => undefined });
        scanButton(root).click();

        view.show({ kind: 'status', tone: 'progress', title: 'Connecting…' });
        camera.grant();
        await settle();

        expect(camera.track.stop).toHaveBeenCalled();
      } finally {
        camera.restore();
      }
    });

    it('lets the camera go when it is stopped while the video starts to play', async () => {
      const camera = deferredCamera();
      // The video never starts to play: the start waits there for ever.
      const play = vi
        .spyOn(HTMLMediaElement.prototype, 'play')
        .mockImplementation(() => new Promise<void>(() => undefined));
      try {
        const { root, view } = page();
        view.show({ kind: 'welcome', iosTab: false, onLink: () => undefined });
        scanButton(root).click();
        camera.grant();
        await settle();
        expect(play).toHaveBeenCalled();
        expect(camera.track.stop).not.toHaveBeenCalled();

        // Stopped while the video is starting: the camera goes at once.
        const stop = [...root.querySelectorAll('button')].find(
          (b) => b.textContent === 'Stop the camera',
        ) as HTMLButtonElement;
        stop.click();

        expect(camera.track.stop).toHaveBeenCalled();
      } finally {
        play.mockRestore();
        camera.restore();
      }
    });

    it('keeps the camera on while it scans', async () => {
      const camera = deferredCamera();
      try {
        const { root, view } = page();
        view.show({ kind: 'welcome', iosTab: false, onLink: () => undefined });
        scanButton(root).click();

        camera.grant();
        await settle();

        expect(camera.track.stop).not.toHaveBeenCalled();
        expect(root.querySelector('video')).not.toBeNull();
        // And it goes off when the screen does.
        view.show({ kind: 'hidden' });
        expect(camera.track.stop).toHaveBeenCalled();
      } finally {
        camera.restore();
      }
    });
  });

  it('refuses to run inside another page, and says what the browser lacks', () => {
    const root = document.createElement('div');

    showFramed(root);
    expect(root.textContent).toContain('does not run inside another page');

    showUnsupported(root, 'IndexedDB');
    expect(root.textContent).toContain('It has no IndexedDB.');
  });
});
