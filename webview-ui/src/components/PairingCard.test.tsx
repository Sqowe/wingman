/**
 * Component tests for the pairing card.
 *
 * The card draws the QR code the host computed, and shows what became of the
 * attempt. What matters: the code is an SVG drawn from the matrix (never a
 * `data:` image and never injected HTML), the link is shown as text as well,
 * and a finished attempt says so instead of pretending to be live.
 */
import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { PairingCard } from './PairingCard';
import type { PairingCardItem } from '../store';

vi.mock('../vscodeApi', () => ({
  vscode: { postMessage: vi.fn() },
}));

/** A small matrix — the shape does not matter for the drawing. */
const ROWS = ['1111111', '1000001', '1011101', '1010101', '1011101', '1000001', '1111111'];

function makeItem(over: Partial<PairingCardItem> = {}): PairingCardItem {
  return {
    itemKind: 'pairing',
    id: 'pair-1',
    rows: ROWS,
    link: 'https://relay.example.com/pair#m=machine-1&s=abc',
    expiresAt: Date.now() + 300_000,
    status: 'waiting',
    timestamp: Date.now(),
    ...over,
  };
}

describe('PairingCard', () => {
  it('draws the QR code as an SVG', () => {
    const { container } = render(<PairingCard item={makeItem()} />);
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    // The path is the matrix: one module per dark cell.
    const path = svg?.querySelector('path');
    expect(path?.getAttribute('d')).toContain('M0 0');
    // No image and no injected markup: the code is drawn, not embedded.
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('keeps the quiet zone inside the viewport', () => {
    const { container } = render(<PairingCard item={makeItem()} />);
    const svg = container.querySelector('svg');
    // Four modules of margin on every side: the finder patterns must not
    // touch the edge of the image, or a phone reads a damaged code.
    expect(svg?.getAttribute('viewBox')).toBe(`-4 -4 ${ROWS.length + 8} ${ROWS.length + 8}`);
    const background = svg?.querySelector('rect');
    expect(background?.getAttribute('width')).toBe(String(ROWS.length + 8));
    expect(background?.getAttribute('x')).toBe('-4');
  });

  it('shows the link as text, so a phone that cannot scan can still be paired', () => {
    render(<PairingCard item={makeItem()} />);
    expect(
      screen.getByText('https://relay.example.com/pair#m=machine-1&s=abc'),
    ).toBeInTheDocument();
  });

  it('waits for the phone while the code is live', () => {
    render(<PairingCard item={makeItem()} />);
    expect(screen.getByText(/Waiting for the phone/)).toBeInTheDocument();
  });

  it('says the phone is paired, and names it', () => {
    render(<PairingCard item={makeItem({ status: 'approved', deviceName: 'iPhone Safari' })} />);
    expect(screen.getByText(/Paired\./)).toBeInTheDocument();
    expect(screen.getByText(/iPhone Safari/)).toBeInTheDocument();
    // The code itself is gone: it is spent.
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('says the pairing was refused', () => {
    render(<PairingCard item={makeItem({ status: 'refused', deviceName: 'Stranger' })} />);
    expect(screen.getByText(/Refused\./)).toBeInTheDocument();
    expect(screen.getByText(/Pair a Phone/)).toBeInTheDocument();
  });

  it('says the code ran out', () => {
    render(<PairingCard item={makeItem({ status: 'expired' })} />);
    expect(screen.getByText(/The code ran out\./)).toBeInTheDocument();
  });

  it('names the phone that asked, and stops offering the spent code', () => {
    render(<PairingCard item={makeItem({ status: 'requested', deviceName: 'iPad' })} />);
    expect(screen.getByText(/A phone asked to be paired/)).toBeInTheDocument();
    expect(screen.getByText(/"iPad" asked/)).toBeInTheDocument();
    // The code is spent the moment a phone asks: no QR code, no link.
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByText(/relay\.example\.com/)).toBeNull();
  });

  it('says the relay connection dropped, and how to try again', () => {
    render(<PairingCard item={makeItem({ status: 'disconnected' })} />);
    expect(screen.getByText(/The relay connection dropped\./)).toBeInTheDocument();
    expect(screen.getByText(/Pair a Phone/)).toBeInTheDocument();
    expect(screen.queryByRole('img')).toBeNull();
  });
});
