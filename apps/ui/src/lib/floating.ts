import { useEffect } from 'preact/hooks';

/** Widest a hover card or tip gets (matches max-width: 20rem in styles.css). */
export const CARD_MAX_W = 320;

export interface CardPlacement extends Record<string, string> {
  left: string;
  top: string;
  transform: string;
}

/**
 * Fixed-position placement for a card anchored to an element: centred under it (or above it
 * when there is no room below), and clamped so it never runs off either side of the viewport.
 */
export function placeCard(anchor: DOMRect, opts: { width?: number; height?: number } = {}): CardPlacement {
  const w = Math.min(opts.width ?? CARD_MAX_W, window.innerWidth - 16);
  const h = opts.height ?? 220;
  const half = w / 2;
  const x = Math.min(Math.max(anchor.left + anchor.width / 2, half + 8), window.innerWidth - half - 8);
  const above = anchor.bottom + h + 8 > window.innerHeight && anchor.top > h + 8;
  return { left: `${x}px`, top: `${above ? anchor.top - 6 : anchor.bottom + 6}px`, transform: above ? 'translate(-50%, -100%)' : 'translateX(-50%)' };
}

/** Closes an open fixed-position card when the page scrolls or the Escape key is pressed. */
export function useDismiss(open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
}
