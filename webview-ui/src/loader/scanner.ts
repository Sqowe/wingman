/**
 * The in-page QR scanner — the camera and a JavaScript decoder.
 *
 * Safari has no `BarcodeDetector` (design doc §15.2), so the frames are
 * decoded with `jsqr`. On an iPhone this is how the Home Screen app pairs:
 * the system camera opens a QR link in Safari, whose storage is not the
 * app's. Pasting the link is the fallback that always works.
 */

import jsQR from 'jsqr';

/** A running scanner. */
export interface Scanner {
  stop(): void;
}

/** How often a frame is decoded, in milliseconds. */
const SCAN_INTERVAL_MS = 200;

/** The largest side a frame is decoded at: enough for a code held up to a phone. */
const MAX_SIDE = 640;

/** The scan was stopped before the camera was ready. */
export class ScanAborted extends Error {
  constructor() {
    super('the scan was stopped');
    this.name = 'ScanAborted';
  }
}

/**
 * Start the camera in `video` and decode its frames until a code is found.
 *
 * Rejects when the camera cannot be used — no permission, no camera, a page
 * that is not secure — and with {@link ScanAborted} when `signal` stops it
 * first. `onCode` is called once, with the decoded text; the caller stops
 * the scanner.
 *
 * The camera is let go **the moment** `signal` is aborted, at whatever step
 * the start is: once the camera is granted, nothing waits between the abort
 * and the tracks being stopped — not the video starting to play, not a step
 * that never ends. A camera that is on with nothing to stop it would stay on.
 */
export async function startScanner(
  video: HTMLVideoElement,
  onCode: (text: string) => void,
  signal: AbortSignal,
): Promise<Scanner> {
  if (signal.aborted) throw new ScanAborted();
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('no camera access');
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: 'environment' },
    audio: false,
  });

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    for (const track of stream.getTracks()) track.stop();
    video.srcObject = null;
  };
  // Stopped while the permission was asked: the camera goes at once.
  if (signal.aborted) {
    stop();
    throw new ScanAborted();
  }
  // From here on, an abort stops the camera without waiting for anything.
  signal.addEventListener('abort', stop, { once: true });

  try {
    video.srcObject = stream;
    try {
      await video.play();
    } catch {
      // A video that does not play yet still gives frames once it does;
      // the decoding below waits for them.
    }
    if (signal.aborted) throw new ScanAborted();
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });

    const tick = (): void => {
      if (stopped) return;
      const width = video.videoWidth;
      const height = video.videoHeight;
      if (context && width > 0 && height > 0) {
        const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const image = context.getImageData(0, 0, canvas.width, canvas.height);
        const found = jsQR(image.data, image.width, image.height, {
          inversionAttempts: 'dontInvert',
        });
        if (found?.data) {
          onCode(found.data);
          return;
        }
      }
      timer = setTimeout(tick, SCAN_INTERVAL_MS);
    };
    timer = setTimeout(tick, SCAN_INTERVAL_MS);
  } catch (err) {
    stop();
    signal.removeEventListener('abort', stop);
    throw err;
  }
  return { stop };
}
