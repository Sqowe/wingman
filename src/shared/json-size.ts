/**
 * The size of a value in the JSON that carries it.
 *
 * Every bound in the remote code is a bound on **bytes**: the relay's cap
 * is on the ciphertext (§5.1), and the host's own bounds — the catch-up
 * buffer's, the phones' queues' — are on what the host holds in memory.
 *
 * So the size is counted the way the bytes are counted:
 *
 * - **in UTF-8 bytes**, not in characters: a Chinese character is three
 *   bytes and one UTF-16 code unit, and an emoji outside the basic plane
 *   is four bytes and two code units. A bound that counted characters
 *   would let three times the text through.
 * - **with the escaping**: a quote, a backslash or a newline takes two
 *   characters in the JSON where the text took one.
 *
 * The count is deliberately a little generous — it is a bound, not a
 * ledger — and it is the **same** count everywhere: the buffer, the
 * queues and the batch splitting all use this one, so that a bound in one
 * place cannot mean something else in another.
 */

/**
 * The size of a value in the JSON that carries it, in bytes.
 */
export function sizeOfJson(value: unknown): number {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case 'string':
      return sizeOfString(value);
    case 'number':
      // A number is charged what its **longest** form may cost: the JSON
      // of a small number is a few characters, the JSON of a large one
      // (or of one in the exponent form) is longer, and a bound has to
      // cover the longest.
      return Number.isFinite(value) ? 32 : 12;
    case 'boolean':
      return 5;
    case 'object': {
      if (Array.isArray(value)) {
        let size = 2;
        for (const item of value) size += sizeOfJson(item) + 1;
        return size;
      }
      let size = 2;
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        // The key is a string in the JSON too: its bytes and its escaping
        // are counted, and the quotes and the colon with it.
        size += sizeOfString(key) + 1 + sizeOfJson(item) + 1;
      }
      return size;
    }
    default:
      return 8;
  }
}

/**
 * The size of a string in the JSON that carries it, in bytes.
 *
 * The quotes are counted, the text is counted in UTF-8 bytes, and the
 * escaping is counted on top: a quote or a backslash takes two characters
 * in the JSON where the text took one, and a control character takes six
 * (`\u00xx`).
 *
 * The count is deliberately **generous**: it is a bound, not a ledger, and
 * a bound that is a little too large is the safe kind.
 *
 * The text is counted in **one pass, without a copy**: the strings measured
 * here are a tool's output, megabytes at a time, and encoding them only to
 * learn their length would allocate as much again for every event.
 */
export function sizeOfString(value: string): number {
  let size = 2;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      if (code === 0x22 || code === 0x5c) {
        // A quote or a backslash: two characters in the JSON.
        size += 2;
      } else if (code < 0x20) {
        // A control character: `\u00xx`, six. (`\n` and its kind take two;
        // six is the generous count.)
        size += 6;
      } else {
        size += 1;
      }
    } else if (code < 0x800) {
      size += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        // A character outside the basic plane: four bytes, two code units.
        size += 4;
        i += 1;
      } else {
        // A surrogate on its own is not a character: the JSON writes it as
        // `\udxxx` — six bytes.
        size += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      size += 6;
    } else {
      size += 3;
    }
  }
  return size;
}

/**
 * The size of a **string body** in the JSON that carries it, in bytes.
 *
 * The text without its quotes: the size of the string minus the two
 * quotes. It is what a text grows by when it is joined to another one.
 */
export function sizeOfStringBody(value: string): number {
  return sizeOfString(value) - 2;
}
