/**
 * The pairing card — the QR code a phone scans to be paired.
 *
 * The matrix arrives from the host as plain data (`rows`, one string per
 * row) and is drawn here as an SVG. Two things it must not be: a `data:`
 * image — that would mean a CSP change — and injected HTML, which the
 * webview does not allow at all.
 *
 * The link is shown as text as well, because a phone that cannot scan (a
 * camera that will not focus, a browser with no camera at all) can still be
 * paired by pasting it.
 */

import { useEffect, useMemo, useState } from 'react';
import type { PairingCardItem } from '../store';

/**
 * The QR matrix as one SVG path.
 *
 * One path rather than a rectangle per module: a 41×41 matrix would be 1681
 * elements, and the path is a fraction of that. Each module is a unit square
 * drawn with a relative move, so the path stays short.
 */
function matrixPath(rows: string[]): string {
  let path = '';
  for (let y = 0; y < rows.length; y++) {
    const row = rows[y];
    for (let x = 0; x < row.length; x++) {
      if (row[x] === '1') path += `M${x} ${y}h1v1h-1z`;
    }
  }
  return path;
}

/** How the card stands. */
const STATUS_LABELS: Record<PairingCardItem['status'], string> = {
  waiting: 'Waiting for the phone…',
  requested: 'A phone asked to be paired…',
  approved: 'Paired.',
  refused: 'Refused.',
  expired: 'The code ran out.',
  cancelled: 'Cancelled.',
  disconnected: 'The relay connection dropped.',
  failed: 'The pairing failed.',
};

interface Props {
  item: PairingCardItem;
}

export function PairingCard({ item }: Props): React.JSX.Element {
  const [now, setNow] = useState(() => Date.now());
  const waiting = item.status === 'waiting';

  // The countdown only ticks while the code can still be used.
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  const path = useMemo(() => matrixPath(item.rows), [item.rows]);
  const size = item.rows.length;

  const secondsLeft = waiting
    ? Math.max(0, Math.round((item.expiresAt - now) / 1000))
    : 0;

  return (
    <div
      className={`pairing-card pairing-card--${item.status}`}
      role="group"
      aria-label="Pair a phone"
    >
      <div className="pairing-card__head">
        <span className="pairing-card__chip">Remote Control</span>
        <span className="pairing-card__status">{STATUS_LABELS[item.status]}</span>
      </div>

      {waiting && (
        <>
          {size > 0 && (
            <svg
              className="pairing-card__qr"
              // The quiet zone is **inside** the viewport: four modules of
              // margin on every side, as the standard asks. Without it the
              // finder patterns touch the edge of the image, and a phone
              // reads that as a damaged code.
              viewBox={`-4 -4 ${size + 8} ${size + 8}`}
              shapeRendering="crispEdges"
              role="img"
              aria-label="QR code for pairing a phone"
            >
              {/* The quiet zone: the white margin around the code. */}
              <rect x={-4} y={-4} width={size + 8} height={size + 8} fill="#ffffff" />
              <path d={path} fill="#000000" />
            </svg>
          )}
          <p className="pairing-card__note">
            Scan this with the phone's camera. The code answers one request and
            {secondsLeft > 0 ? ` runs out in ${secondsLeft} s.` : ' has run out.'}
          </p>
          <p className="pairing-card__link">{item.link}</p>
        </>
      )}

      {item.status === 'requested' && (
        <p className="pairing-card__note">
          {item.deviceName ? <>&quot;{item.deviceName}&quot; asked</> : <>A phone asked</>} to be
          paired with this computer. Answer in the VS Code dialog; the phone is paired once it
          confirms that it has its key.
        </p>
      )}

      {item.status === 'approved' && item.deviceName && (
        <p className="pairing-card__note">
          &quot;{item.deviceName}&quot; is paired with this computer.
        </p>
      )}
      {(item.status === 'refused' ||
        item.status === 'expired' ||
        item.status === 'cancelled' ||
        item.status === 'disconnected' ||
        item.status === 'failed') && (
        <p className="pairing-card__note">
          {item.status === 'failed' ? (
            'The details are in the output channel.'
          ) : (
            <>
              Make a new code to try again: <strong>Sqowe Wingman: Pair a Phone</strong>.
            </>
          )}
        </p>
      )}
    </div>
  );
}
