/**
 * The QR code of a pairing link.
 *
 * The matrix is computed **on the host** and sent to the webview, which
 * draws it as an SVG. Two reasons:
 *
 *  - the phone's page is a *second* build of the webview, and the pairing
 *    code is shown in the VS Code panel — one implementation, two surfaces;
 *  - a `data:` image would mean a CSP change, and injected HTML is not
 *    allowed in the webview at all. A matrix is plain data: no image, no
 *    markup, nothing to sanitise.
 *
 * The library is a pure-JavaScript encoder; it is bundled into the extension
 * host and adds no native code, so the VSIX stays universal.
 */

import QRCode from 'qrcode';

/**
 * A QR matrix: one string per row, '0' for a light module and '1' for a
 * dark one.
 *
 * Rows of characters rather than a bitmap: the matrix is at most a few
 * thousand modules, and a string per row is a tenth of the size of the
 * equivalent JSON array of arrays — and the webview can turn it into an SVG
 * path without parsing anything.
 */
export interface QrMatrix {
  /** The width and height of the matrix, in modules. */
  size: number;
  /** One string per row. */
  rows: string[];
}

/**
 * The QR matrix of a text.
 *
 * The error correction is **M** (about 15 %): enough for a phone camera
 * reading a screen, without making the matrix so large that the code is
 * hard to scan. The quiet zone is not part of the matrix — the webview adds
 * its own margin, which is a drawing decision and not part of the code.
 */
export function qrMatrix(text: string): QrMatrix {
  const code = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const size = code.modules.size;
  const rows: string[] = [];
  for (let y = 0; y < size; y++) {
    let row = '';
    for (let x = 0; x < size; x++) {
      row += code.modules.get(y, x) ? '1' : '0';
    }
    rows.push(row);
  }
  return { size, rows };
}
