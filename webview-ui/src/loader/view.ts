/**
 * The loader's screens — what the page shows before the UI runs.
 *
 * Plain DOM, built element by element: the loader has no framework, and its
 * text is set as text, never as markup. The page's security policy allows
 * styles from the relay and from `blob:` only, so the stylesheet arrives as
 * a string (`loader.css?inline`) and is added as a `blob:` URL.
 */

import type { PairClientState } from '@shared/remote-pair-client';
import { isValidDeviceName, REMOTE_MAX_DEVICE_NAME_CHARS } from '@shared/remote-messages';
import { startScanner, type Scanner } from './scanner';

/** A screen of the loader. */
export type Screen =
  | { kind: 'hidden' }
  | {
      kind: 'welcome';
      /** An iPhone in a Safari tab: pairing here does not pair the Home Screen app. */
      iosTab: boolean;
      error?: string;
      /** A link was scanned or pasted. */
      onLink: (text: string) => void;
    }
  | {
      kind: 'name';
      name: string;
      /** The phone is paired already; pairing again replaces it. */
      replacing: boolean;
      iosTab: boolean;
      onPair: (name: string) => void;
      onCancel: () => void;
    }
  | { kind: 'waiting'; step: PairClientState; onCancel: () => void }
  | {
      kind: 'status';
      tone: 'progress' | 'waiting' | 'error';
      title: string;
      detail?: string;
      action?: { label: string; run: () => void };
    };

/** Where the loader shows its screens. */
export interface LoaderView {
  show(screen: Screen): void;
}

/** The loader's screens, in the page. */
export class DomView implements LoaderView {
  private _scanner: Scanner | undefined;
  /** The current scan attempt — aborted when it is stopped or its screen goes. */
  private _scanAttempt: AbortController | undefined;

  constructor(
    private readonly _root: HTMLElement,
    private readonly _app: HTMLElement,
  ) {}

  public show(screen: Screen): void {
    this._stopScanner();
    this._root.replaceChildren();
    if (screen.kind === 'hidden') {
      this._root.hidden = true;
      this._app.hidden = false;
      return;
    }
    this._root.hidden = false;
    this._app.hidden = true;
    const card = el('main', 'loader-card');
    card.append(brand());
    switch (screen.kind) {
      case 'welcome':
        this._welcome(card, screen);
        break;
      case 'name':
        this._name(card, screen);
        break;
      case 'waiting':
        this._waiting(card, screen);
        break;
      case 'status':
        this._status(card, screen);
        break;
    }
    this._root.append(card);
  }

  private _welcome(card: HTMLElement, screen: Extract<Screen, { kind: 'welcome' }>): void {
    card.append(el('h1', '', 'Pair this phone'));
    if (screen.iosTab) card.append(iosHint());
    card.append(
      el(
        'p',
        '',
        'In VS Code, run "Wingman: Pair a Phone". Then scan the code it shows, or paste its link.',
      ),
    );
    if (screen.error) card.append(el('p', 'loader-error', screen.error));

    const scan = button('Scan the code', 'primary');
    const scanArea = el('div', 'loader-scan');
    scanArea.hidden = true;
    scan.addEventListener('click', () => {
      scan.disabled = true;
      scanArea.hidden = false;
      void this._startScanner(scanArea, screen.onLink, () => {
        scan.disabled = false;
      });
    });
    card.append(scan, scanArea);

    const form = el('form', 'loader-form') as HTMLFormElement;
    const label = el('label', '', 'Or paste the link');
    const input = el('input', 'loader-input') as HTMLInputElement;
    input.type = 'url';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = 'https://…/pair#m=…';
    label.append(input);
    const go = button('Use the link', 'secondary');
    go.type = 'submit';
    form.append(label, go);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (input.value.trim()) screen.onLink(input.value);
    });
    card.append(form);
  }

  private _name(card: HTMLElement, screen: Extract<Screen, { kind: 'name' }>): void {
    card.append(el('h1', '', 'Name this phone'));
    if (screen.iosTab) card.append(iosHint());
    if (screen.replacing) {
      card.append(
        el('p', 'loader-note', 'This phone is paired already. Pairing it again replaces that pairing.'),
      );
    }
    card.append(
      el(
        'p',
        '',
        'VS Code shows this name when it asks you to approve the phone, and in its list of devices.',
      ),
    );
    const form = el('form', 'loader-form') as HTMLFormElement;
    const input = el('input', 'loader-input') as HTMLInputElement;
    input.value = screen.name;
    input.maxLength = REMOTE_MAX_DEVICE_NAME_CHARS;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', 'Phone name');
    const error = el('p', 'loader-error');
    error.hidden = true;
    const pair = button('Pair', 'primary');
    pair.type = 'submit';
    const cancel = button('Cancel', 'secondary');
    cancel.addEventListener('click', () => screen.onCancel());
    form.append(input, error, pair, cancel);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = input.value.trim();
      // The same rule the host applies: no line breaks, no control
      // characters, nothing that reverses the text (§5.2, step 4).
      if (!isValidDeviceName(name)) {
        error.textContent = 'Use a short name without line breaks or special characters.';
        error.hidden = false;
        return;
      }
      pair.disabled = true;
      screen.onPair(name);
    });
    card.append(form);
  }

  private _waiting(card: HTMLElement, screen: Extract<Screen, { kind: 'waiting' }>): void {
    card.append(el('div', 'loader-spinner'));
    card.append(
      el(
        'h1',
        '',
        screen.step === 'waiting'
          ? 'Approve the phone in VS Code'
          : screen.step === 'keeping'
            ? 'Keeping the key…'
            : 'Connecting…',
      ),
    );
    if (screen.step === 'waiting') {
      card.append(
        el(
          'p',
          '',
          'VS Code is asking whether to pair this phone. A paired phone can read the ' +
            'conversation, send prompts, stop the agent, and answer its questions — ' +
            'including allowing commands to run on the computer.',
        ),
      );
    }
    const cancel = button('Cancel', 'secondary');
    cancel.addEventListener('click', () => screen.onCancel());
    card.append(cancel);
  }

  private _status(card: HTMLElement, screen: Extract<Screen, { kind: 'status' }>): void {
    if (screen.tone === 'progress') card.append(el('div', 'loader-spinner'));
    card.append(el('h1', screen.tone === 'error' ? 'loader-title-error' : '', screen.title));
    if (screen.detail) card.append(el('p', '', screen.detail));
    if (screen.action) {
      const action = screen.action;
      const run = button(action.label, 'primary');
      run.addEventListener('click', () => action.run());
      card.append(run);
    }
  }

  private async _startScanner(
    area: HTMLElement,
    onLink: (text: string) => void,
    onStopped: () => void,
  ): Promise<void> {
    this._stopScanner();
    // Every attempt has its own controller. The camera is asked for and
    // comes later — after a permission prompt, say — and an attempt that was
    // stopped, or whose screen was replaced, is aborted: its camera is let
    // go at once, at whatever step it is, and a code it read is not acted on.
    const controller = new AbortController();
    this._scanAttempt = controller;
    area.replaceChildren();
    const video = document.createElement('video');
    video.className = 'loader-video';
    video.setAttribute('playsinline', '');
    video.muted = true;
    const stop = button('Stop the camera', 'secondary');
    area.append(video, stop);
    const end = (): void => {
      this._stopScanner();
      area.replaceChildren();
      area.hidden = true;
      onStopped();
    };
    stop.addEventListener('click', end);
    let scanner: Scanner;
    try {
      scanner = await startScanner(
        video,
        (text) => {
          if (controller.signal.aborted) return;
          end();
          onLink(text);
        },
        controller.signal,
      );
    } catch {
      if (controller.signal.aborted) return;
      area.replaceChildren(
        el(
          'p',
          'loader-error',
          'The camera could not be used. Paste the link instead — VS Code shows it under the code.',
        ),
      );
      onStopped();
      return;
    }
    if (controller.signal.aborted) {
      scanner.stop();
      return;
    }
    this._scanner = scanner;
  }

  private _stopScanner(): void {
    // The attempt under way, if any, is stopped at whatever step it is.
    this._scanAttempt?.abort();
    this._scanAttempt = undefined;
    this._scanner?.stop();
    this._scanner = undefined;
  }
}

/** The page is shown inside another page: it does not run there. */
export function showFramed(root: HTMLElement): void {
  root.replaceChildren(
    el('main', 'loader-card', 'Wingman does not run inside another page. Open it on its own.'),
  );
}

/** The browser lacks what the page needs. */
export function showUnsupported(root: HTMLElement, missing: string): void {
  const card = el('main', 'loader-card');
  card.append(
    brand(),
    el('h1', '', 'This browser cannot run Wingman'),
    el(
      'p',
      '',
      `It has no ${missing}. Use a current Safari (iOS 16.4 or later) or Chrome.`,
    ),
  );
  root.replaceChildren(card);
}

function iosHint(): HTMLElement {
  const hint = el('div', 'loader-hint');
  hint.append(
    el('strong', '', 'Add Wingman to your Home Screen first.'),
    el(
      'p',
      '',
      'On an iPhone the Home Screen app keeps its own storage: a phone paired here, in ' +
        'Safari, is not paired in the app — and notifications only reach the app. Tap Share, ' +
        'then "Add to Home Screen", open Wingman from there, and pair inside it.',
    ),
  );
  return hint;
}

function brand(): HTMLElement {
  const brand = el('div', 'loader-brand');
  const icon = document.createElement('img');
  icon.src = '/icon-192.png';
  icon.alt = '';
  icon.width = 40;
  icon.height = 40;
  brand.append(icon, el('span', '', 'Wingman'));
  return brand;
}

function button(label: string, kind: 'primary' | 'secondary'): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `loader-button loader-button-${kind}`;
  b.textContent = label;
  return b;
}

function el(tag: string, className: string, text?: string): HTMLElement {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
