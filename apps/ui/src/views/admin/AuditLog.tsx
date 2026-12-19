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

const PAGE = 50;
/**
 * Pages read per load while they come back empty. The real API filters action after paging, so
 * a page of other actions arrives empty with a cursor; the view reads on until it has entries,
 * runs out of cursor, or has read this many pages, then offers to search further.
 */
export const MAX_EMPTY_PAGES = 10;

type Page = { items: AuditEntry[]; nextCursor: string | null };

/**
 * Reads pages from `cursor` until one has entries, the cursor runs out, or MAX_EMPTY_PAGES pages
 * were read. Returns the entries found and the cursor to continue from.
 */
export async function readUntilEntries(load: (cursor: string | null) => Promise<Page>, cursor: string | null): Promise<Page & { pages: number }> {
  const items: AuditEntry[] = [];
  let next = cursor;
  let pages = 0;
  do {
    const p = await load(next);
    pages++;
    items.push(...p.items);
    next = p.nextCursor;
  } while (items.length === 0 && next !== null && pages < MAX_EMPTY_PAGES);
  return { items, nextCursor: next, pages };
}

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
  const [moreState, setMoreState] = useState<{ loading: boolean; error?: Error }>({ loading: false });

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
      limit: PAGE,
    };
  };
  const load = (signal?: AbortSignal) => (after: string | null) => call('listAuditLog', { query: query(after), signal });

  useEffect(() => {
    const ctrl = new AbortController();
    setStatus('loading');
    setMoreState({ loading: false });
    readUntilEntries(load(ctrl.signal), null).then(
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
    setMoreState({ loading: true });
    try {
      const p = await readUntilEntries(load(), cursor);
      setItems((x) => [...x, ...p.items]);
      setCursor(p.nextCursor);
      setMoreState({ loading: false });
    } catch (e) {
      setMoreState({ loading: false, error: e as Error });
    }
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
      {status === 'ok' && items.length === 0 && !cursor && <ViewState kind="empty" title="No audit entries match" />}
      {status === 'ok' && items.length === 0 && cursor && (
        <ViewState kind="empty" title="No matching entries yet">
          <p>None of the entries searched so far match. Older entries have not been searched yet.</p>
        </ViewState>
      )}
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
      {moreState.error && status === 'ok' && <ViewState kind="error" title="Older entries could not be loaded" error={moreState.error} onRetry={() => void more()} />}
      {cursor && status === 'ok' && !moreState.error && (
        <button type="button" class="button" onClick={() => void more()} disabled={moreState.loading}>
          {moreState.loading ? 'Loading…' : items.length === 0 ? 'Search older entries' : 'Load older entries'}
        </button>
      )}
    </section>
  );
}
