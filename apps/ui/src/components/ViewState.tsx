import type { ComponentChildren } from 'preact';
import { ApiError } from '../api/client';

export type ViewStateKind = 'loading' | 'empty' | 'error' | 'learning';

interface Props {
  kind: ViewStateKind;
  title?: string;
  children?: ComponentChildren;
  error?: Error | undefined;
  onRetry?: () => void;
}

const DEFAULT_TITLES: Record<ViewStateKind, string> = {
  loading: 'Loading\u2026',
  empty: 'Nothing to show',
  error: 'Something went wrong',
  learning: 'Learning',
};

const GLYPH: Record<ViewStateKind, string> = { loading: '\u23f3', empty: '\u2205', error: '\u26a0', learning: '\u2026' };

export function errorText(error: Error | undefined): string {
  if (!error) return '';
  if (error instanceof ApiError) {
    if (error.code === 'range_too_large') return `${error.message}. Choose a shorter time range.`;
    if (error.code === 'forbidden') return 'This needs the admin role.';
    if (error.code === 'unauthenticated') return 'Your session has expired. Reload the page to sign in again.';
    if (error.code === 'network') return error.message;
    return `${error.message} (${error.status} ${error.code})`;
  }
  return error.message;
}

/** Loading, empty, error and learning states, shared by every view. */
export function ViewState({ kind, title, children, error, onRetry }: Props) {
  const role = kind === 'error' ? 'alert' : 'status';
  return (
    <div class={`view-state view-state-${kind}`} role={role} aria-live={kind === 'error' ? 'assertive' : 'polite'} data-state={kind}>
      <span class="view-state-glyph" aria-hidden="true">
        {GLYPH[kind]}
      </span>
      <div>
        <p class="view-state-title">{title ?? DEFAULT_TITLES[kind]}</p>
        {error && <p>{errorText(error)}</p>}
        {children}
        {onRetry && (
          <button type="button" class="button" onClick={onRetry}>
            Retry
          </button>
        )}
      </div>
    </div>
  );
}
