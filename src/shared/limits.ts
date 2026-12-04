/**
 * Transport-agnostic shared limits.
 *
 * Imported by both the extension host and the webview; must contain only
 * plain constants with no runtime imports.
 */

/** Maximum prompt size accepted from the webview (bytes, UTF-8). */
export const MAX_PROMPT_BYTES = 32_768; // 32 KB

/**
 * Maximum characters in the answer to a question card — from the panel or
 * from a phone.
 *
 * A single-choice answer echoes back an option pi itself sent, and a
 * multiple-choice answer is a short list of indices, so anything larger than
 * this is malformed or hostile. Generous enough for a long option string that
 * carried a folded-in description.
 */
export const MAX_DIALOG_ANSWER_CHARS = 8_192;

/**
 * Maximum characters in the answer to an `editor` card.
 *
 * An editor's answer is the text it was given, edited — and that can be far
 * longer than any other answer. It is the largest answer a surface may send;
 * the other kinds are held to {@link MAX_DIALOG_ANSWER_CHARS} once the host
 * knows which question the answer is for.
 */
export const MAX_EDITOR_ANSWER_CHARS = 262_144;

/**
 * Maximum byte length accepted for a clipboard write from the webview.
 * Prevents memory / DoS issues from oversized payloads.
 * Enforced both webview-side (before sending) and host-side (in validation).
 */
export const MAX_CLIPBOARD_BYTES = 5_242_880; // 5 MB

/**
 * Maximum byte length accepted for a patch string sent in openDiff
 * messages from the webview. Patches beyond this are almost certainly a bug or
 * an abuse attempt — reject early rather than running the diff algorithm.
 */
export const MAX_PATCH_BYTES = 1_048_576; // 1 MB

/**
 * Maximum decoded byte length for a single image attached to a prompt.
 *
 * Deliberately generous: pi shrinks every image itself before the model sees
 * it (`images.autoResize`, on by default — Photon worker, ≤2000×2000 and
 * ≤4.5 MB, see pi's `dist/utils/image-resize-core.js`). A tighter cap here
 * only rejects screenshots that pi would have compressed perfectly well, and
 * the user sees nothing but a note that disappears after a few seconds.
 *
 * Enforced both webview-side and host-side.
 */
export const MAX_IMAGE_BYTES = 20_971_520; // 20 MB

/**
 * Maximum number of images that may be attached to one prompt.
 * Prevents memory pressure from very large multi-image payloads.
 */
export const MAX_IMAGES_PER_PROMPT = 10;

/**
 * Allowlisted image MIME types accepted for attachment.
 * Matches the set accepted by pi's RPC image content blocks.
 */
export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

/** Union type of the allowed image MIME types. */
export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

/**
 * Maximum total decoded byte size across all images in one prompt.
 * 10 images × 20 MB each could be 200 MB; cap the combined payload at 40 MB
 * to protect VS Code's webview message bus and extension-host memory.
 */
export const MAX_TOTAL_IMAGE_BYTES = 41_943_040; // 40 MB
