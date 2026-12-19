import type { ResourceDefinition } from '@routemon/contracts';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { adminResource, type Row } from '../../api/client';
import { useApp } from '../../app/context';
import { ViewState } from '../../components/ViewState';
import { displayValue, useReferenceOptions } from './fields';

const PAGE = 200;
/** Field types offered as filters (exact match on the server). */
const FILTER_TYPES = new Set(['enum', 'reference', 'boolean', 'string', 'integer', 'number']);

/**
 * Generic list for any admin resource: listed fields as columns, filterable fields as filters.
 * Filters go to the server as query parameters (exact match), as the real listRows takes them.
 */
export function ResourceList({ def, defs }: { def: ResourceDefinition; defs: ResourceDefinition[] }) {
  const { link } = useApp();
  const [rows, setRows] = useState<Row[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [error, setError] = useState<Error>();
  const [moreState, setMoreState] = useState<{ loading: boolean; error?: Error }>({ loading: false });
  // Applied filters (sent to the server) and the text being typed into text filters.
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [tick, setTick] = useState(0);
  const refs = useReferenceOptions(def, defs);

  useEffect(() => {
    setFilters({});
    setDraft({});
  }, [def.name]);

  const active = useMemo(() => Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== '')), [filters]);

  useEffect(() => {
    const ctrl = new AbortController();
    setStatus('loading');
    setMoreState({ loading: false });
    adminResource.list(def.name, { limit: PAGE, filters: active }, ctrl.signal).then(
      (p) => {
        setRows(p.items);
        setCursor(p.nextCursor);
        setStatus('ok');
      },
      (e: Error) => {
        if (e.name === 'AbortError') return;
        setError(e);
        setStatus('error');
      },
    );
    return () => ctrl.abort();
  }, [def.name, tick, JSON.stringify(active)]);

  const more = async () => {
    if (!cursor) return;
    setMoreState({ loading: true });
    try {
      const p = await adminResource.list(def.name, { cursor, limit: PAGE, filters: active });
      setRows((r) => [...r, ...p.items]);
      setCursor(p.nextCursor);
      setMoreState({ loading: false });
    } catch (e) {
      setMoreState({ loading: false, error: e as Error });
    }
  };

  const columns = def.fields.filter((f) => f.listed);
  const filterable = def.fields.filter((f) => f.filterable && FILTER_TYPES.has(f.type));
  const shown = useMemo(() => {
    const dir = def.sort.direction === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => String(a[def.sort.field] ?? '').localeCompare(String(b[def.sort.field] ?? ''), undefined, { numeric: true }) * dir);
  }, [rows, def]);
  const filtered = Object.keys(active).length > 0;
  const apply = (next: Record<string, string>) => {
    setDraft(next);
    setFilters(next);
  };

  return (
    <section aria-labelledby="resource-h">
      <div class="view-head">
        <h1 id="resource-h">{def.title}</h1>
        <a class="button" href={link(`/admin/${def.name}/new`)}>
          New {def.title.replace(/s$/, '').toLowerCase()}
        </a>
      </div>
      {filterable.length > 0 && (
        <form
          class="filters"
          role="search"
          aria-label={`Filter ${def.title}`}
          onSubmit={(e) => {
            e.preventDefault();
            apply(draft);
          }}
        >
          {filterable.map((f) => {
            const opts = f.type === 'enum' ? new Map((f.options ?? []).map((o) => [o, o])) : f.type === 'reference' ? refs.get(f.references ?? '') : f.type === 'boolean' ? new Map([['true', 'Yes'], ['false', 'No']]) : undefined;
            const id = `filter-${def.name}-${f.name}`;
            return (
              <label key={f.name} class="field-inline" for={id}>
                <span>{f.label}</span>
                {opts && opts.size > 0 ? (
                  <select id={id} value={draft[f.name] ?? ''} onChange={(e) => apply({ ...draft, [f.name]: (e.target as HTMLSelectElement).value })}>
                    <option value="">Any</option>
                    {[...opts].map(([k, l]) => (
                      <option key={k} value={k}>
                        {l}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id={id}
                    type={f.type === 'integer' || f.type === 'number' ? 'number' : 'search'}
                    aria-describedby={`filter-${def.name}-hint`}
                    value={draft[f.name] ?? ''}
                    onInput={(e) => setDraft({ ...draft, [f.name]: (e.target as HTMLInputElement).value })}
                  />
                )}
              </label>
            );
          })}
          {filterable.some((f) => !(f.type === 'enum' || f.type === 'reference' || f.type === 'boolean')) && (
            <>
              <button type="submit" class="button">
                Filter
              </button>
              <span id={`filter-${def.name}-hint`} class="muted small">
                Text filters match the whole value.
              </span>
            </>
          )}
          {filtered && (
            <button type="button" class="button button-quiet" onClick={() => apply({})}>
              Clear filters
            </button>
          )}
        </form>
      )}
      {status === 'error' && <ViewState kind="error" error={error} onRetry={() => setTick((t) => t + 1)} />}
      {status === 'loading' && <ViewState kind="loading" title={`Loading ${def.title.toLowerCase()}…`} />}
      {status === 'ok' && rows.length === 0 && !filtered && (
        <ViewState kind="empty" title={`No ${def.title.toLowerCase()} yet`}>
          <p>
            <a href={link(`/admin/${def.name}/new`)}>Create the first one</a>.
          </p>
        </ViewState>
      )}
      {status === 'ok' && rows.length === 0 && filtered && <ViewState kind="empty" title={`No ${def.title.toLowerCase()} match these filters`} />}
      {status === 'ok' && rows.length > 0 && (
        <>
          <p class="muted" role="status">
            {rows.length} {rows.length === 1 ? 'row' : 'rows'} loaded{filtered ? ' (filtered)' : ''}
            {cursor ? '; more available' : ''}
          </p>
          <table class="data-table">
            <caption class="visually-hidden">{def.title}</caption>
            <thead>
              <tr>
                {columns.map((c) => (
                  <th key={c.name} scope="col">
                    {c.label}
                  </th>
                ))}
                <th scope="col">
                  <span class="visually-hidden">Open</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const id = String(r[def.primaryKey]);
                return (
                  <tr key={id}>
                    {columns.map((c) => (
                      <td key={c.name}>
                        {c.name === 'state' && r[c.name] === 'learning' ? (
                          <span class="tag tag-learning">{'\u2026'} learning</span>
                        ) : (
                          displayValue(c, r[c.name], c.type === 'reference' ? refs.get(c.references ?? '') : undefined)
                        )}
                      </td>
                    ))}
                    <td>
                      <a href={link(`/admin/${def.name}/${encodeURIComponent(id)}`)} aria-label={`Open ${columns[0] ? String(r[columns[0].name] ?? id) : id}`}>
                        Open
                      </a>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {moreState.error && <ViewState kind="error" title="More rows could not be loaded" error={moreState.error} onRetry={() => void more()} />}
          {cursor && !moreState.error && (
            <button type="button" class="button" onClick={() => void more()} disabled={moreState.loading}>
              {moreState.loading ? 'Loading…' : 'Load more'}
            </button>
          )}
        </>
      )}
    </section>
  );
}
