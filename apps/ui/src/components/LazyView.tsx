import type { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { ViewState } from './ViewState';

/** Renders a view module loaded on demand (each view is its own chunk). */
export function LazyView<P extends object>({ load, props }: { load: () => Promise<ComponentType<P>>; props: P }) {
  const [state, setState] = useState<{ C: ComponentType<P> | null; error?: Error }>({ C: null });
  useEffect(() => {
    let live = true;
    setState({ C: null });
    load().then(
      (C) => live && setState({ C }),
      (error: Error) => live && setState({ C: null, error }),
    );
    return () => {
      live = false;
    };
  }, [load]);
  if (state.error) return <ViewState kind="error" title="This view failed to load" error={state.error} />;
  if (!state.C) return <ViewState kind="loading" />;
  const C = state.C;
  return <C {...props} />;
}
