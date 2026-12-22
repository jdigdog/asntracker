import { useId } from 'preact/hooks';
import { GLOSSARY, type GlossaryTerm } from '../lib/glossary';

/**
 * A small ⓘ button with a definition shown on hover or keyboard focus. The text is also the
 * button's accessible description, so screen readers announce it without hovering.
 */
export function InfoTip({ term, text, label }: { term?: GlossaryTerm; text?: string; label?: string }) {
  const id = useId();
  const body = text ?? (term ? GLOSSARY[term] : '');
  if (!body) return null;
  return (
    <span class="infotip">
      <button type="button" class="infotip-button" aria-label={label ? `About ${label}` : 'More information'} aria-describedby={id}>
        <span aria-hidden="true">{'\u24d8'}</span>
      </button>
      <span role="tooltip" id={id} class="infotip-body">
        {body}
      </span>
    </span>
  );
}

/** A label followed by its ⓘ. */
export function Term({ children, term }: { children: string; term: GlossaryTerm }) {
  return (
    <>
      {children}
      <InfoTip term={term} label={children} />
    </>
  );
}
