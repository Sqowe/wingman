/**
 * Component tests for the Composer's image-attachment path.
 *
 * The composer is the first hop of the image pipeline (webview → host → pi),
 * and a file that is rejected there leaves no trace at all: no chip, no
 * warning, and a prompt that silently reaches the model without the image.
 * These tests pin the behaviour that must be observable:
 *
 *  - a supported image reaches `onSend` (the pipeline's happy path),
 *  - an unsupported MIME type is rejected *and reported* to the user,
 *  - pressing Enter while the image is still being read does not send a
 *    prompt without the attachment (and does not throw the attachment away).
 */
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

const posted: unknown[] = [];

vi.mock('../vscodeApi', () => ({
  vscode: {
    postMessage: (m: unknown) => { posted.push(m); },
    getState: () => undefined,
    setState: (s: unknown) => s,
  },
}));

import { Composer } from './Composer';
import type { AttachedImage, PiCommand } from '@shared/messages';

// ── Environment stubs ──────────────────────────────────────────────────────

// jsdom has no object-URL support — stub it, and restore whatever was there.
const realCreateObjectURL = URL.createObjectURL;
const realRevokeObjectURL = URL.revokeObjectURL;
const revokeObjectURL = vi.fn();

beforeAll(() => {
  (URL as unknown as Record<string, unknown>).createObjectURL = () => 'blob:mock';
  (URL as unknown as Record<string, unknown>).revokeObjectURL = revokeObjectURL;
});

afterAll(() => {
  (URL as unknown as Record<string, unknown>).createObjectURL = realCreateObjectURL;
  (URL as unknown as Record<string, unknown>).revokeObjectURL = realRevokeObjectURL;
});

/** A 1x1 PNG, base64-encoded. */
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeFile(name: string, type: string, bytes = PNG_B64): File {
  const bin = atob(bytes);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return new File([buf], name, { type });
}

/** Render the composer with a captured `onSend`. */
function renderComposer(overrides?: {
  supportsImages?: boolean;
  commands?: PiCommand[];
  commandsLoaded?: boolean;
}) {
  const { sends } = renderComposerWithRerender(overrides);
  return { sends };
}

/** Render the composer and expose a `rerender` that can flip `supportsImages`. */
function renderComposerWithRerender(overrides?: {
  supportsImages?: boolean;
  commands?: PiCommand[];
  commandsLoaded?: boolean;
}) {
  const sends: Array<{ text: string; images?: AttachedImage[] }> = [];
  const element = (opts: { supportsImages: boolean; commands: PiCommand[]; commandsLoaded: boolean }) => (
    <Composer
      isStreaming={false}
      piStatus={{ kind: 'found', path: '/x', version: '1' }}
      promptError={null}
      commands={opts.commands}
      commandsLoaded={opts.commandsLoaded}
      supportsImages={opts.supportsImages}
      modelName="TestModel"
      onSend={(text, images) => { sends.push({ text, images }); }}
    />
  );
  const base = {
    supportsImages: overrides?.supportsImages ?? true,
    commands: overrides?.commands ?? [],
    commandsLoaded: overrides?.commandsLoaded ?? true,
  };
  const { rerender } = render(element(base));
  return {
    sends,
    /** Re-render with new props — a boolean flips `supportsImages`. */
    rerender: (arg: boolean | Partial<typeof base>) => {
      const patch = typeof arg === 'boolean' ? { supportsImages: arg } : arg;
      rerender(element({ ...base, ...patch }));
    },
  };
}

/** Fake a paste carrying one clipboard item of the given type. */
function pasteImage(file: File) {
  const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
  const items = [{ kind: 'file', type: file.type, getAsFile: () => file }];
  fireEvent.paste(textarea, { clipboardData: { items } });
}

function typeAndSend(text: string) {
  const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
  textarea.value = text;
  fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false });
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('Composer — image attachment', () => {
  beforeEach(() => { posted.length = 0; });
  afterEach(() => { document.body.innerHTML = ''; });

  it('sends a pasted image with the prompt', async () => {
    const { sends } = renderComposer();
    pasteImage(makeFile('shot.png', 'image/png'));

    await waitFor(() => {
      expect(document.querySelector('.composer__chip')).toBeTruthy();
    });

    typeAndSend('what is this?');

    expect(sends).toHaveLength(1);
    expect(sends[0].text).toBe('what is this?');
    expect(sends[0].images).toHaveLength(1);
    expect(sends[0].images?.[0].mimeType).toBe('image/png');
    expect(sends[0].images?.[0].data).toBe(PNG_B64);
  });

  it('reports an unsupported image type instead of dropping it silently', async () => {
    const { sends } = renderComposer();
    pasteImage(makeFile('scan.tiff', 'image/tiff'));

    // The user must be told — a silent drop is what made "the model never saw
    // my image" impossible to diagnose.
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('not a supported image type');
    });
    expect(document.querySelector('.composer__chip')).toBeFalsy();

    typeAndSend('hello');
    expect(sends).toHaveLength(1);
    expect(sends[0].images).toBeUndefined();
  });

  it('does not send while an image is still being read', async () => {
    // Replace FileReader with one that never completes on its own, so the
    // read is still in flight when Enter is pressed.
    const realReader = globalThis.FileReader;
    class StuckFileReader {
      onload: ((e: unknown) => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      result: string | null = null;
      readAsDataURL() { /* never fires — the read stays pending */ }
      abort() { this.onabort?.(); }
    }
    (globalThis as unknown as Record<string, unknown>).FileReader = StuckFileReader;

    try {
      const { sends } = renderComposer();
      pasteImage(makeFile('shot.png', 'image/png'));

      // The read starts synchronously inside the paste handler, so Enter is
      // pressed while it is still in flight.
      typeAndSend('too early');

      // The prompt must not be sent: the image would be lost with it.
      expect(sends).toHaveLength(0);
      // The user is told why, and the text stays in the box so they can just
      // press Enter again.
      expect(screen.getByRole('status').textContent).toContain('Still loading the attached image');
      const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
      expect(textarea.value).toBe('too early');
    } finally {
      (globalThis as unknown as Record<string, unknown>).FileReader = realReader;
    }
  });

  it('ignores a paste that carries no image', () => {
    const { sends } = renderComposer();
    const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.paste(textarea, { clipboardData: { items: [{ kind: 'string', type: 'text/plain' }] } });

    typeAndSend('plain text');
    expect(sends).toHaveLength(1);
    expect(sends[0].images).toBeUndefined();
  });

  it('reports a clipboard image that cannot be read as a file', async () => {
    const { sends } = renderComposer();
    const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
    // The clipboard looks like it holds an image, but the browser refuses to
    // hand it over as a file — the user must be told, not left guessing.
    const items = [{ kind: 'file', type: 'image/png', getAsFile: () => null }];
    fireEvent.paste(textarea, { clipboardData: { items } });

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('Could not read the image from the clipboard');
    });

    typeAndSend('hello');
    expect(sends).toHaveLength(1);
    expect(sends[0].images).toBeUndefined();
  });

  it('sends every attachment, not just the ones from the last render', async () => {
    const { sends } = renderComposer();
    pasteImage(makeFile('one.png', 'image/png'));
    await waitFor(() => {
      expect(document.querySelectorAll('.composer__chip')).toHaveLength(1);
    });
    pasteImage(makeFile('two.png', 'image/png'));
    await waitFor(() => {
      expect(document.querySelectorAll('.composer__chip')).toHaveLength(2);
    });

    typeAndSend('both please');

    expect(sends).toHaveLength(1);
    expect(sends[0].images).toHaveLength(2);
    expect(sends[0].images?.map((i) => i.fileName)).toEqual(['one.png', 'two.png']);
  });

  it('releases the preview URL of a sent attachment', async () => {
    revokeObjectURL.mockClear();
    const { sends } = renderComposer();
    pasteImage(makeFile('one.png', 'image/png'));
    await waitFor(() => {
      expect(document.querySelector('.composer__chip')).toBeTruthy();
    });

    typeAndSend('send it');
    expect(sends).toHaveLength(1);

    // The blob URL must be revoked when the attachment is cleared — otherwise
    // every sent image leaks its preview for the lifetime of the webview.
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock');
  });

  it('does not resend the same attachment with the next prompt', async () => {
    const { sends } = renderComposer();
    pasteImage(makeFile('one.png', 'image/png'));
    await waitFor(() => {
      expect(document.querySelector('.composer__chip')).toBeTruthy();
    });

    const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
    textarea.value = 'twice';
    // Both key presses land inside one act() block, so React has not
    // re-rendered (and the reducer has not cleared the attachments) between
    // them — the case where the same attachment could travel twice.
    act(() => {
      fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false });
      fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false });
    });

    expect(sends).toHaveLength(1);
    expect(sends[0].images).toHaveLength(1);
  });

  it('reports a file that could not be read', async () => {
    const realReader = globalThis.FileReader;
    class FailingFileReader {
      onload: ((e: unknown) => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      result: string | null = null;
      error: unknown = null;
      readAsDataURL() { this.onerror?.(); }
      abort() { this.onabort?.(); }
    }
    (globalThis as unknown as Record<string, unknown>).FileReader = FailingFileReader;

    try {
      renderComposer();
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = makeFile('broken.png', 'image/png');
      const fileList = { length: 1, 0: file, item: () => file } as unknown as FileList;
      fireEvent.change(input, { target: { files: fileList } });

      // The failure must be visible — a rejected attachment must never
      // vanish without a word.
      await waitFor(() => {
        expect(screen.getByRole('status').textContent).toContain('Could not read "broken.png"');
      });
      expect(document.querySelector('.composer__chip')).toBeFalsy();
    } finally {
      (globalThis as unknown as Record<string, unknown>).FileReader = realReader;
    }
  });

  it('does not block the next prompt after the attachments were cleared', async () => {
    const realReader = globalThis.FileReader;
    let aborted = false;
    class StuckFileReader {
      onload: ((e: unknown) => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      result: string | null = null;
      readAsDataURL() { /* never completes on its own */ }
      abort() { aborted = true; this.onabort?.(); }
    }
    (globalThis as unknown as Record<string, unknown>).FileReader = StuckFileReader;

    try {
      const { sends, rerender } = renderComposerWithRerender();
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = makeFile('stuck.png', 'image/png');
      const fileList = { length: 1, 0: file, item: () => file } as unknown as FileList;
      fireEvent.change(input, { target: { files: fileList } });

      // The model switches to one that cannot take images: the attachments
      // are cleared, which must also abort the read that is still running.
      rerender(false);
      await waitFor(() => {
        expect(aborted).toBe(true);
      });

      // A plain text prompt must not be blocked by the orphaned read.
      typeAndSend('just text');
      expect(sends).toHaveLength(1);
      expect(sends[0].text).toBe('just text');

      // The abort is internal — it must not explain itself with a note that
      // would overwrite the message the user actually needs.
      expect(screen.queryByRole('status')?.textContent ?? '').not.toContain('was cancelled');
    } finally {
      (globalThis as unknown as Record<string, unknown>).FileReader = realReader;
    }
  });

  it('sends the text without the image when a read never finishes', async () => {
    const realReader = globalThis.FileReader;
    class StuckFileReader {
      onload: ((e: unknown) => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      result: string | null = null;
      readAsDataURL() { /* never completes on its own */ }
      abort() { this.onabort?.(); }
    }
    (globalThis as unknown as Record<string, unknown>).FileReader = StuckFileReader;
    vi.useFakeTimers();

    try {
      const { sends } = renderComposer();
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = makeFile('stuck.png', 'image/png');
      const fileList = { length: 1, 0: file, item: () => file } as unknown as FileList;
      fireEvent.change(input, { target: { files: fileList } });

      // The read is stuck. Waiting must not block the prompt forever.
      vi.advanceTimersByTime(11_000);
      typeAndSend('text only');

      expect(sends).toHaveLength(1);
      expect(sends[0].text).toBe('text only');
      expect(sends[0].images).toBeUndefined();
      expect(screen.getByRole('status').textContent).toContain('did not finish loading');
    } finally {
      vi.useRealTimers();
      (globalThis as unknown as Record<string, unknown>).FileReader = realReader;
    }
  });

  it('sends the images that were ready when another read hangs', async () => {
    const realReader = globalThis.FileReader;
    /** Completes for the first file, hangs for the second. */
    class MixedFileReader {
      onload: ((e: unknown) => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      result: string | null = null;
      private static calls = 0;
      readAsDataURL() {
        MixedFileReader.calls += 1;
        if (MixedFileReader.calls === 1) {
          this.result = `data:image/png;base64,${PNG_B64}`;
          this.onload?.({ target: { result: this.result } });
        }
        // the second read never completes
      }
      abort() { this.onabort?.(); }
    }
    (globalThis as unknown as Record<string, unknown>).FileReader = MixedFileReader;
    vi.useFakeTimers();

    try {
      const { sends } = renderComposer();
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;

      // First file: the read completes synchronously in the stub.
      const first = makeFile('ready.png', 'image/png');
      fireEvent.change(input, {
        target: { files: { length: 1, 0: first, item: () => first } as unknown as FileList },
      });
      // No waitFor here: fake timers would stall it, and the read already
      // completed synchronously.
      expect(document.querySelector('.composer__chip')).toBeTruthy();

      // Second file: the read hangs.
      const second = makeFile('hung.png', 'image/png');
      fireEvent.change(input, {
        target: { files: { length: 1, 0: second, item: () => second } as unknown as FileList },
      });

      vi.advanceTimersByTime(11_000);
      typeAndSend('text with one image');

      // The image that was ready must go out; the note must say so.
      expect(sends).toHaveLength(1);
      expect(sends[0].images).toHaveLength(1);
      expect(sends[0].images?.[0].fileName).toBe('ready.png');
      expect(screen.getByRole('status').textContent).toContain('sent with the image(s) that were ready');
    } finally {
      vi.useRealTimers();
      (globalThis as unknown as Record<string, unknown>).FileReader = realReader;
    }
  });
});

// ── Slash commands and images ─────────────────────────────────────────────────
//
// pi knows three kinds of slash command, and they differ in what happens to
// an attached image:
//   - an extension command swallows the prompt — the model is never called,
//     so the image has nowhere to go;
//   - a prompt template (/footprint) and a skill (/skill:…) are expanded by
//     pi into an ordinary prompt that still carries its images.
//
// Dropping the image of a prompt template is what made attachments silently
// vanish from every /footprint task.

const PROMPT_TEMPLATE: PiCommand[] = [
  { name: '/footprint', description: 'Footprint to investigation prompt', source: 'prompt' },
];
const SKILL_COMMAND: PiCommand[] = [
  { name: '/skill:review-fix-loop', description: 'Review loop', source: 'skill' },
];
const EXTENSION_COMMAND: PiCommand[] = [
  { name: '/usage', description: 'Show account usage', source: 'extension' },
];

describe('Composer — slash commands and images', () => {
  beforeEach(() => { posted.length = 0; });
  afterEach(() => { document.body.innerHTML = ''; });

  async function attachPng() {
    pasteImage(makeFile('shot.png', 'image/png'));
    await waitFor(() => {
      expect(document.querySelector('.composer__chip')).toBeTruthy();
    });
  }

  it('sends the image with a prompt template (/footprint)', async () => {
    const { sends } = renderComposer({ commands: PROMPT_TEMPLATE });
    await attachPng();

    typeAndSend('/footprint what is this?');

    expect(sends).toHaveLength(1);
    // pi expands the template into an ordinary prompt — the image must go
    // with it.
    expect(sends[0].images).toHaveLength(1);
    expect(sends[0].images?.[0].mimeType).toBe('image/png');
  });

  it('sends the image with a skill command (/skill:…)', async () => {
    const { sends } = renderComposer({ commands: SKILL_COMMAND });
    await attachPng();

    typeAndSend('/skill:review-fix-loop check this');

    expect(sends).toHaveLength(1);
    expect(sends[0].images).toHaveLength(1);
  });

  it('keeps the image when the command source is unknown', async () => {
    // A command pi describes without a `source` cannot be classified. The
    // image is withheld and the attachment kept — see the
    // "unclassifiable commands" suite for the details.
    const { sends } = renderComposer({
      commands: [{ name: '/mystery', description: 'no source reported' }],
    });
    await attachPng();

    typeAndSend('/mystery what is this?');

    expect(sends).toHaveLength(1);
    expect(sends[0].images).toBeUndefined();
    expect(document.querySelector('.composer__chip')).toBeTruthy();
  });

  it('does not send the image with an extension command, and keeps the attachment', async () => {
    const { sends } = renderComposer({ commands: EXTENSION_COMMAND });
    await attachPng();

    typeAndSend('/usage show me');

    expect(sends).toHaveLength(1);
    // pi swallows the prompt of an extension command — the image is dropped.
    expect(sends[0].images).toBeUndefined();
    // …but the attachment is kept for the next prompt, and the user is told.
    expect(document.querySelector('.composer__chip')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('does not send images');
  });

  it('clears the attachment after a prompt-template send (no duplicate)', async () => {
    const { sends } = renderComposer({ commands: PROMPT_TEMPLATE });
    await attachPng();

    typeAndSend('/footprint first');
    expect(sends).toHaveLength(1);
    expect(sends[0].images).toHaveLength(1);
    // The image was consumed by the prompt it was sent with.
    expect(document.querySelector('.composer__chip')).toBeFalsy();

    typeAndSend('plain follow-up');
    expect(sends).toHaveLength(2);
    expect(sends[1].images).toBeUndefined();
  });

  it('keeps a rejection note on screen — a loss must not disappear', () => {
    vi.useFakeTimers();
    try {
      renderComposer();
      pasteImage(makeFile('scan.tiff', 'image/tiff'));

      // The note is raised synchronously by the paste handler.
      expect(screen.getByRole('status').textContent).toContain('not a supported image type');
      // A five-second flash is exactly what made the loss invisible — a
      // report of a lost file stays until the attachment list changes.
      vi.advanceTimersByTime(30_000);
      expect(screen.getByRole('status').textContent).toContain('not a supported image type');
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Sticky note lifecycle ─────────────────────────────────────────────────────
//
// A sticky note reports a loss. It must survive the commits of the very
// action that produced it — pasting a valid PNG together with an invalid TIFF
// must not lose the TIFF's rejection when the PNG's read completes.

describe('Composer — sticky note lifecycle', () => {
  beforeEach(() => { posted.length = 0; });
  afterEach(() => { document.body.innerHTML = ''; });

  it('keeps a rejection visible when a valid file of the same batch is attached', async () => {
    const { sends } = renderComposer();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const good = makeFile('good.png', 'image/png');
    const bad = makeFile('bad.tiff', 'image/tiff');
    fireEvent.change(input, {
      target: { files: { length: 2, 0: good, 1: bad, item: (i: number) => (i === 0 ? good : bad) } as unknown as FileList },
    });

    // The rejection is reported immediately…
    expect(screen.getByRole('status').textContent).toContain('not a supported image type');

    // …and must still be there once the valid file's read completes and the
    // attachment is committed.
    await waitFor(() => {
      expect(document.querySelector('.composer__chip')).toBeTruthy();
    });
    expect(screen.getByRole('status').textContent).toContain('not a supported image type');

    // The valid file is attached and travels with the prompt.
    typeAndSend('go');
    expect(sends).toHaveLength(1);
    expect(sends[0].images).toHaveLength(1);
    expect(sends[0].images?.[0].fileName).toBe('good.png');
  });

  it('keeps the "did not finish loading" warning after the prompt went out', async () => {
    const realReader = globalThis.FileReader;
    class StuckFileReader {
      onload: ((e: unknown) => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      result: string | null = null;
      readAsDataURL() { /* never completes */ }
      abort() { this.onabort?.(); }
    }
    (globalThis as unknown as Record<string, unknown>).FileReader = StuckFileReader;
    vi.useFakeTimers();

    try {
      const { sends } = renderComposer();
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = makeFile('stuck.png', 'image/png');
      fireEvent.change(input, {
        target: { files: { length: 1, 0: file, item: () => file } as unknown as FileList },
      });

      vi.advanceTimersByTime(11_000);
      typeAndSend('text only');

      expect(sends).toHaveLength(1);
      expect(sends[0].images).toBeUndefined();
      expect(screen.getByRole('status').textContent).toContain('did not finish loading');

      // The image was not sent — that is a loss, and a five-second flash is
      // exactly how such a loss goes unnoticed.
      vi.advanceTimersByTime(30_000);
      expect(screen.getByRole('status').textContent).toContain('did not finish loading');
    } finally {
      vi.useRealTimers();
      (globalThis as unknown as Record<string, unknown>).FileReader = realReader;
    }
  });

  it('drops the previous rejection when a new batch of files is attached', async () => {
    renderComposer();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const bad = makeFile('bad.tiff', 'image/tiff');
    fireEvent.change(input, {
      target: { files: { length: 1, 0: bad, item: () => bad } as unknown as FileList },
    });
    expect(screen.getByRole('status').textContent).toContain('not a supported image type');

    // A new batch of files supersedes the old complaint.
    const good = makeFile('good.png', 'image/png');
    fireEvent.change(input, {
      target: { files: { length: 1, 0: good, item: () => good } as unknown as FileList },
    });
    await waitFor(() => {
      expect(document.querySelector('.composer__chip')).toBeTruthy();
    });
    expect(screen.queryByRole('status')?.textContent ?? '').not.toContain('not a supported image type');
  });
});

// ── Unclassifiable commands ───────────────────────────────────────────────────
//
// When pi's metadata does not say what a command does — an older pi that
// reports no `source`, or a command list that has not arrived yet — the
// composer must not guess. It withholds the image and keeps the attachment,
// so a wrong guess never costs the user the picture.

describe('Composer — unclassifiable commands', () => {
  beforeEach(() => { posted.length = 0; });
  afterEach(() => { document.body.innerHTML = ''; });

  async function attachPng() {
    pasteImage(makeFile('shot.png', 'image/png'));
    await waitFor(() => {
      expect(document.querySelector('.composer__chip')).toBeTruthy();
    });
  }

  it('withholds the image for a known command with no reported source', async () => {
    const { sends } = renderComposer({
      commands: [{ name: '/mystery', description: 'no source reported' }],
    });
    await attachPng();

    typeAndSend('/mystery what is this?');

    expect(sends).toHaveLength(1);
    expect(sends[0].images).toBeUndefined();
    // The attachment is kept — a wrong guess must not cost the picture.
    expect(document.querySelector('.composer__chip')).toBeTruthy();
    // …and the user is told, in a note that stays.
    expect(screen.getByRole('status').textContent).toContain('Cannot tell whether');
  });

  it('withholds the image when the command list has not arrived yet', async () => {
    const { sends } = renderComposer({ commands: [], commandsLoaded: false });
    await attachPng();

    typeAndSend('/usage what is this?');

    expect(sends).toHaveLength(1);
    expect(sends[0].images).toBeUndefined();
    expect(document.querySelector('.composer__chip')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Cannot tell whether');
  });

  it('sends the image with an ordinary prompt while the command list is missing', async () => {
    // The list says nothing about an ordinary prompt — the image travels.
    const { sends } = renderComposer({ commands: [], commandsLoaded: false });
    await attachPng();

    typeAndSend('what is this?');

    expect(sends).toHaveLength(1);
    expect(sends[0].images).toHaveLength(1);
  });

  it('sends the image with an unknown token once the command list has arrived', async () => {
    // pi knows no such command and sends the text to the model as it is.
    const { sends } = renderComposer({ commands: [], commandsLoaded: true });
    await attachPng();

    typeAndSend('/usr/local/bin --flag');

    expect(sends).toHaveLength(1);
    expect(sends[0].images).toHaveLength(1);
  });
});

// ── Preflight and command-metadata updates ────────────────────────────────────

describe('Composer — preflight and live metadata', () => {
  beforeEach(() => { posted.length = 0; });
  afterEach(() => { document.body.innerHTML = ''; });

  it('reads only the files that fit the limits — no reader for the rest', async () => {
    // The aggregate limit must be enforced BEFORE any FileReader starts.
    // With the raised limits, ten files of 19 MB each would otherwise
    // produce ~267 MiB of base64 in the webview before the cap rejected
    // most of them.
    const realReader = globalThis.FileReader;
    let started = 0;
    class CountingFileReader {
      onload: ((e: unknown) => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      result: string | null = null;
      readAsDataURL() { started += 1; }
      abort() { this.onabort?.(); }
    }
    (globalThis as unknown as Record<string, unknown>).FileReader = CountingFileReader;

    try {
      renderComposer();
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      // Five files that each fit the per-image cap; only two of them fit
      // under the total cap together.
      const big = 19 * 1024 * 1024;
      const files = Array.from({ length: 5 }, (_, i) => {
        const f = makeFile(`big${i}.png`, 'image/png');
        Object.defineProperty(f, 'size', { value: big });
        return f;
      });
      fireEvent.change(input, {
        target: {
          files: {
            length: files.length,
            0: files[0],
            1: files[1],
            2: files[2],
            3: files[3],
            4: files[4],
            item: (i: number) => files[i],
          } as unknown as FileList,
        },
      });

      // Only the files that fit the total cap are read.
      expect(started).toBe(2);
    } finally {
      (globalThis as unknown as Record<string, unknown>).FileReader = realReader;
    }
  });

  it('re-classifies the prompt when the command list arrives', async () => {
    // The command list can arrive after the first render. The composer must
    // not keep a stale classification: before the list is there the image is
    // withheld, after it arrives the same prompt carries the image.
    const { sends, rerender } = renderComposerWithRerender({ commands: [], commandsLoaded: false });
    pasteImage(makeFile('shot.png', 'image/png'));
    await waitFor(() => {
      expect(document.querySelector('.composer__chip')).toBeTruthy();
    });

    typeAndSend('/footprint what is this?');
    expect(sends).toHaveLength(1);
    expect(sends[0].images).toBeUndefined();

    // The list arrives — a new commands array and a new loaded flag.
    rerender({
      commands: [{ name: '/footprint', description: 'Footprint', source: 'prompt' }],
      commandsLoaded: true,
    });

    typeAndSend('/footprint and now?');
    expect(sends).toHaveLength(2);
    expect(sends[1].images).toHaveLength(1);
  });
});

// The off state of the 📎 button. The phone shows the button in exactly this
// state (its supportsImages is always false), but these tests run the VS Code
// build (__WINGMAN_REMOTE__ is false here): they cover the shared off-state
// behaviour, not the phone's own text, tap target or toolbar layout.
describe('Composer — attach button when images cannot be attached', () => {
  beforeEach(() => { posted.length = 0; });
  afterEach(() => { document.body.innerHTML = ''; });

  it('is dimmed but stays tappable, and a tap explains why', () => {
    renderComposer({ supportsImages: false });
    const button = screen.getByRole('button', { name: 'Attach image' });

    // aria-disabled, not disabled: a disabled button gets no click and no
    // tooltip, so the user would never learn why it is off.
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveClass('composer__attach--off');
    expect(button).toHaveAttribute('title', "TestModel doesn't accept images.");

    fireEvent.click(button);
    expect(screen.getByRole('status').textContent).toContain("TestModel doesn't accept images.");
  });
});
