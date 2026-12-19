import type { AuditEntry, Json, ResourceDefinition } from '@routemon/contracts';
import { useEffect, useState } from 'preact/hooks';
import { call } from '../../api/client';
import { PARAM_ENUMS } from '../../api/generated';
import { ViewState } from '../../components/ViewState';
import { fmtTime, fromInputValue } from '../../lib/time';

interface Filters {
  user: string;
  resource: string;
  action: string;
  from: string;
  to: string;
}

const EMPTY: Filters = { user: '', resource: '', action: '', from: '', to: '' };

/** Keys whose values differ between two JSON objects. */
export function changedKeys(before: Json | null, after: Json | null): string[] {
  const obj = (v: Json | null) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const a = obj(before);
  const b = obj(after);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).sort();
}

/** Read-only audit log, newest first, with filters and before/after values. */
export function AuditLog({ defs }: { defs: ResourceDefinition[] }) {
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const [items, setItems] = useState<AuditEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [error, setError] = useState<Error>();

  const query = (after: string | null) => {
    const from = filters.from ? fromInputValue(filters.from) : null;
    const to = filters.to ? fromInputValue(filters.to) : null;
    return {
      ...(filters.user ? { user: filters.user } : {}),
      ...(filters.resource ? { resource: filters.resource } : {}),
      ...(filters.action ? { action: filters.action as (typeof PARAM_ENUMS.listAuditLog.action)[number] } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(after ? { cursor: after } : {}),
      limit: 50,
    };
  };

  useEffect(() => {
    const ctrl = new AbortController();
    setStatus('loading');
    call('listAuditLog', { query: query(null), signal: ctrl.signal }).then(
      (p) => {
        setItems(p.items);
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
  }, [filters]);

  const more = async () => {
    if (!cursor) return;
    const p = await call('listAuditLog', { query: query(cursor) });
    setItems((x) => [...x, ...p.items]);
    setCursor(p.nextCursor);
  };

  const set = (k: keyof Filters) => (e: Event) => setDraft({ ...draft, [k]: (e.target as HTMLInputElement).value });
  const resources = [...new Set([...defs.map((d) => d.name), 'settings', 'config'])];

  return (
    <section aria-labelledby="audit-h">
      <h1 id="audit-h">Audit log</h1>
      <form
        class="filters"
        role="search"
        aria-label="Filter the audit log"
        onSubmit={(e) => {
          e.preventDefault();
          setFilters(draft);
        }}
      >
        <label class="field-inline" for="audit-user">
          <span>User</span>
          <input id="audit-user" type="search" value={draft.user} onInput={set('user')} />
        </label>
        <label class="field-inline" for="audit-resource">
          <span>Resource</span>
          <select id="audit-resource" value={draft.resource} onChange={set('resource')}>
            <option value="">Any</option>
            {resources.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <label class="field-inline" for="audit-action">
          <span>Action</span>
          <select id="audit-action" value={draft.action} onChange={set('action')}>
            <option value="">Any</option>
            {PARAM_ENUMS.listAuditLog.action.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>
        <label class="field-inline" for="audit-from">
          <span>From (UTC)</span>
          <input id="audit-from" type="datetime-local" value={draft.from} onInput={set('from')} />
        </label>
        <label class="field-inline" for="audit-to">
          <span>To (UTC)</span>
          <input id="audit-to" type="datetime-local" value={draft.to} onInput={set('to')} />
        </label>
        <button type="submit" class="button">
          Filter
        </button>
      </form>
      {status === 'error' && <ViewState kind="error" error={error} onRetry={() => setFilters({ ...filters })} />}
      {status === 'loading' && <ViewState kind="loading" title="Loading the audit log…" />}
      {status === 'ok' && items.length === 0 && <ViewState kind="empty" title="No audit entries match" />}
      {status === 'ok' && items.length > 0 && (
        <table class="data-table">
          <caption class="visually-hidden">Audit entries, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">User</th>
              <th scope="col">Action</th>
              <th scope="col">Resource</th>
              <th scope="col">Reason</th>
              <th scope="col">Change</th>
            </tr>
          </thead>
          <tbody>
            {items.map((a) => {
              const keys = changedKeys(a.before, a.after);
              return (
                <tr key={a.id}>
                  <td>{fmtTime(a.at)}</td>
                  <td>
                    {a.user} <span class="role-tag">{a.role}</span>
                  </td>
                  <td>{a.action}</td>
                  <td>
                    {a.resource}
                    {a.resourceId && <div class="muted small">{a.resourceId}</div>}
                  </td>
                  <td>{a.reason ?? '\u2014'}</td>
                  <td>
                    <details>
                      <summary>{keys.length ? `${keys.length} field${keys.length === 1 ? '' : 's'}: ${keys.slice(0, 4).join(', ')}${keys.length > 4 ? '…' : ''}` : 'details'}</summary>
                      <div class="json-pair">
                        <div>
                          <h3>Before</h3>
                          <pre>{JSON.stringify(a.before, null, 2)}</pre>
                        </div>
                        <div>
                          <h3>After</h3>
                          <pre>{JSON.stringify(a.after, null, 2)}</pre>
                        </div>
                      </div>
                    </details>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {cursor && status === 'ok' && (
        <button type="button" class="button" onClick={() => void more()}>
          Load older entries
        </button>
      )}
    </section>
  );
}
