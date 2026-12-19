import type { ResourceDefinition } from '@routemon/contracts';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { adminResource, type Row } from '../../api/client';
import { useApp } from '../../app/context';
import { ViewState } from '../../components/ViewState';
import { displayValue, useReferenceOptions } from './fields';

/** Generic list for any admin resource: listed fields as columns, filterable fields as filters. */
export function ResourceList({ def, defs }: { def: ResourceDefinition; defs: ResourceDefinition[] }) {
  const { link } = useApp();
  const [rows, setRows] = useState<Row[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [error, setError] = useState<Error>();
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [tick, setTick] = useState(0);
  const refs = useReferenceOptions(def, defs);

  useEffect(() => {
    const ctrl = new AbortController();
    setStatus('loading');
    setFilters({});
    adminResource.list(def.name, { limit: 200 }, ctrl.signal).then(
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
  }, [def.name, tick]);

  const more = async () => {
    if (!cursor) return;
    const p = await adminResource.list(def.name, { cursor, limit: 200 });
    setRows((r) => [...r, ...p.items]);
    setCursor(p.nextCursor);
  };

  const columns = def.fields.filter((f) => f.listed);
  const filterable = def.fields.filter((f) => f.filterable && (f.type === 'enum' || f.type === 'reference' || f.type === 'boolean' || f.type === 'string'));
  const shown = useMemo(() => {
    const dir = def.sort.direction === 'asc' ? 1 : -1;
    return rows
      .filter((r) =>
        Object.entries(filters).every(([k, v]) => {
          if (!v) return true;
          const f = def.fields.find((x) => x.name === k);
          const cell = r[k];
          if (f?.type === 'string') return String(cell ?? '').toLowerCase().includes(v.toLowerCase());
          return String(cell) === v;
        }),
      )
      .sort((a, b) => String(a[def.sort.field] ?? '').localeCompare(String(b[def.sort.field] ?? ''), undefined, { numeric: true }) * dir);
  }, [rows, filters, def]);

  return (
    <section aria-labelledby="resource-h">
      <div class="view-head">
        <h1 id="resource-h">{def.title}</h1>
        <a class="button" href={link(`/admin/${def.name}/new`)}>
          New {def.title.replace(/s$/, '').toLowerCase()}
        </a>
      </div>
      {filterable.length > 0 && (
        <form class="filters" role="search" aria-label={`Filter ${def.title}`} onSubmit={(e) => e.preventDefault()}>
          {filterable.map((f) => {
            const opts = f.type === 'enum' ? new Map((f.options ?? []).map((o) => [o, o])) : f.type === 'reference' ? refs.get(f.references ?? '') : f.type === 'boolean' ? new Map([['true', 'Yes'], ['false', 'No']]) : undefined;
            const id = `filter-${def.name}-${f.name}`;
            return (
              <label key={f.name} class="field-inline" for={id}>
                <span>{f.label}</span>
                {opts ? (
                  <select id={id} value={filters[f.name] ?? ''} onChange={(e) => setFilters({ ...filters, [f.name]: (e.target as HTMLSelectElement).value })}>
                    <option value="">Any</option>
                    {[...opts].map(([k, l]) => (
                      <option key={k} value={k}>
                        {l}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input id={id} type="search" value={filters[f.name] ?? ''} onInput={(e) => setFilters({ ...filters, [f.name]: (e.target as HTMLInputElement).value })} />
                )}
              </label>
            );
          })}
        </form>
      )}
      {status === 'error' && <ViewState kind="error" error={error} onRetry={() => setTick((t) => t + 1)} />}
      {status === 'loading' && <ViewState kind="loading" title={`Loading ${def.title.toLowerCase()}…`} />}
      {status === 'ok' && rows.length === 0 && (
        <ViewState kind="empty" title={`No ${def.title.toLowerCase()} yet`}>
          <p>
            <a href={link(`/admin/${def.name}/new`)}>Create the first one</a>.
          </p>
        </ViewState>
      )}
      {status === 'ok' && rows.length > 0 && (
        <>
          <p class="muted" role="status">
            {shown.length} of {rows.length} shown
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
          {cursor && (
            <button type="button" class="button" onClick={() => void more()}>
              Load more
            </button>
          )}
        </>
      )}
    </section>
  );
}
