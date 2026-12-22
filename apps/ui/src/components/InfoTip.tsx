import { useId, useRef, useState } from 'preact/hooks';
import { placeCard, useDismiss, type CardPlacement } from '../lib/floating';
import { GLOSSARY, type GlossaryTerm } from '../lib/glossary';

/**
 * A small ⓘ button with a definition. It opens on hover, on keyboard focus and on click or tap
 * (toggling), stays open while the pointer is over the tip, and closes on Escape, on scroll or
 * when the pointer and focus leave. The definition is also the button's accessible description.
 * The tip is fixed to the viewport so scroll containers and tables never clip it.
 *
 * Don't put one inside a table header: it would become part of every cell's header name.
 */
export function InfoTip({ term, text, label }: { term?: GlossaryTerm; text?: string; label?: string }) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const [pinned, setPinned] = useState(false);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [place, setPlace] = useState<CardPlacement | null>(null);
  const open = pinned || hover || focus;
  const close = () => {
    setPinned(false);
    setHover(false);
    setFocus(false);
  };
  useDismiss(open, close);
  const body = text ?? (term ? GLOSSARY[term] : '');
  if (!body) return null;
  const measure = () => button.current && setPlace(placeCard(button.current.getBoundingClientRect(), { height: 120 }));
  return (
    <span class="infotip" onMouseEnter={() => (measure(), setHover(true))} onMouseLeave={() => setHover(false)}>
      <button
        ref={button}
        type="button"
        class="infotip-button"
        aria-label={label ? `About ${label}` : 'More information'}
        aria-describedby={id}
        aria-expanded={open}
        onClick={() => {
          // A second click closes it even while the pointer and focus are still on the button.
          if (pinned) return close();
          measure();
          setPinned(true);
        }}
        onFocus={() => (measure(), setFocus(true))}
        onBlur={() => (setFocus(false), setPinned(false))}
      >
        <span aria-hidden="true">{'\u24d8'}</span>
      </button>
      <span role="tooltip" id={id} class={`infotip-body${open && place ? ' infotip-open' : ''}`} style={place ?? undefined}>
        {body}
      </span>
    </span>
  );
}
