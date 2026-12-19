import type { Json, ResourceDefinition } from '@routemon/contracts';
import { useEffect, useRef, useState } from 'preact/hooks';
import { adminResource, ApiError, type Row } from '../../api/client';
import { useApp } from '../../app/context';
import { errorText, ViewState } from '../../components/ViewState';
import { fmtMs, fmtPct, fmtTime } from '../../lib/time';
import { FieldInput, fromFieldValue, toFieldValue, useReferenceOptions, type FieldValue } from './fields';

const POLL_MS = 800;
const POLL_LIMIT = 60;

/** Is this refusal one an override reason can lift? (e.g. address outside published ranges) */
const needsOverride = (e: unknown) => e instanceof ApiError && e.status === 422 && /override/i.test(e.message);

/** Generic create and edit form for any admin resource, plus its actions and delete policy. */
export function ResourceForm({ def, defs, id }: { def: ResourceDefinition; defs: ResourceDefinition[]; id: string | null }) {
  const { go, link } = useApp();
  const [row, setRow] = useState<Row | null>(null);
  const [values, setValues] = useState<Record<string, FieldValue>>(() => (id ? {} : Object.fromEntries(def.fields.map((f) => [f.name, toFieldValue(f, f.default)]))));
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>(id ? 'loading' : 'ok');
  const [loadError, setLoadError] = useState<Error>();
  const [formError, setFormError] = useState<string | null>(null);
  const [override, setOverride] = useState<{ needed: boolean; reason: string }>({ needed: false, reason: '' });
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const refs = useReferenceOptions(def, defs);
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (!id) return;
    const ctrl = new AbortController();
    adminResource.get(def.name, id, ctrl.signal).then(
      (r) => {
        setRow(r);
        setValues(Object.fromEntries(def.fields.map((f) => [f.name, toFieldValue(f, r[f.name])])));
        setStatus('ok');
      },
      (e: Error) => {
        if (e.name === 'AbortError') return;
        setLoadError(e);
        setStatus('error');
      },
    );
    return () => ctrl.abort();
  }, [def.name, id]);

  useEffect(() => {
    if (formError) errorRef.current?.focus();
  }, [formError]);

  if (status === 'error') return <ViewState kind="error" error={loadError} />;
  if (status === 'loading') return <ViewState kind="loading" title="Loading…" />;

  const editable = def.fields.filter((f) => !f.readOnly);
  const readOnly = id ? def.fields.filter((f) => f.readOnly) : [];

  const submit = async (e: Event) => {
    e.preventDefault();
    setFormError(null);
    setNotice(null);
    const body: Record<string, unknown> = {};
    try {
      for (const f of editable) {
        const v = fromFieldValue(f, values[f.name] ?? '');
        if (id && row) {
          if (JSON.stringify(v) !== JSON.stringify(row[f.name] ?? null)) body[f.name] = v;
        } else if (v !== null) body[f.name] = v;
      }
    } catch (err) {
      setFormError((err as Error).message);
      return;
    }
    if (override.needed) {
      if (override.reason.trim().length < 3) {
        setFormError('Give a reason of at least 3 characters for the override.');
        return;
      }
      body.override = { reason: override.reason.trim() };
    }
    if (id && Object.keys(body).length === 0) {
      setNotice('Nothing changed.');
      return;
    }
    setSaving(true);
    try {
      const saved = id ? await adminResource.update(def.name, id, body) : await adminResource.create(def.name, body);
      const savedId = String(saved[def.primaryKey] ?? id);
      setOverride({ needed: false, reason: '' });
      if (!id) go(`/admin/${def.name}/${encodeURIComponent(savedId)}`);
      else {
        setRow(saved);
        setValues(Object.fromEntries(def.fields.map((f) => [f.name, toFieldValue(f, saved[f.name])])));
        setNotice('Saved. The change is in the audit log.');
      }
    } catch (err) {
      if (needsOverride(err)) setOverride((o) => ({ ...o, needed: true }));
      setFormError(errorText(err as Error));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    const verb = def.deletePolicy.kind === 'retire-if-referenced' ? 'Retire or delete' : 'Delete';
    if (!window.confirm(`${verb} this ${def.title.replace(/s$/, '').toLowerCase()}?`)) return;
    try {
      const r = await adminResource.remove(def.name, id!);
      if (r.outcome === 'retired') {
        setNotice('Retired: it has history, so it was kept and marked retired.');
        const fresh = await adminResource.get(def.name, id!);
        setRow(fresh);
        setValues(Object.fromEntries(def.fields.map((f) => [f.name, toFieldValue(f, fresh[f.name])])));
      } else go(`/admin/${def.name}`);
    } catch (err) {
      setFormError(errorText(err as Error));
    }
  };

  const title = id ? String(row?.[def.fields.find((f) => f.listed)?.name ?? def.primaryKey] ?? id) : `New ${def.title.replace(/s$/, '').toLowerCase()}`;
  return (
    <section aria-labelledby="form-h">
      <p>
        <a href={link(`/admin/${def.name}`)}>{'\u2190'} {def.title}</a>
      </p>
      <h1 id="form-h">{title}</h1>
      {row?.state === 'learning' && (
        <ViewState kind="learning" title="Learning">
          <p>This item is new or its probe changed; its baseline is being learned and no events are raised yet.</p>
        </ViewState>
      )}
      <form class="resource-form" onSubmit={(e) => void submit(e)} noValidate>
        {editable.map((f) => (
          <FieldInput
            key={f.name}
            id={`f-${f.name}`}
            field={f}
            value={values[f.name] ?? ''}
            readOnly={false}
            options={f.type === 'reference' ? refs.get(f.references ?? '') : undefined}
            onChange={(v) => setValues((x) => ({ ...x, [f.name]: v }))}
          />
        ))}
        {override.needed && (
          <fieldset class="override">
            <legend>Override with reason</legend>
            <p>The server refused this value but allows an override. Say why it is correct; the reason is stored with the item and in the audit log.</p>
            <label for="override-reason">Reason (required)</label>
            <textarea id="override-reason" rows={2} required value={override.reason} onInput={(e) => setOverride({ needed: true, reason: (e.target as HTMLTextAreaElement).value })} />
          </fieldset>
        )}
        {formError && (
          <p class="form-error" role="alert" tabIndex={-1} ref={errorRef}>
            {formError}
          </p>
        )}
        {notice && (
          <p class="notice" role="status">
            {notice}
          </p>
        )}
        <div class="button-row">
          <button type="submit" class="button button-primary" disabled={saving}>
            {saving ? 'Saving…' : id ? 'Save changes' : override.needed ? 'Create with override' : 'Create'}
          </button>
          {id && def.deletePolicy.kind !== 'never' && (
            <button type="button" class="button button-danger" onClick={() => void remove()}>
              {def.deletePolicy.kind === 'retire-if-referenced' ? 'Retire or delete' : 'Delete'}
            </button>
          )}
        </div>
      </form>
      {readOnly.length > 0 && row && (
        <dl class="facts">
          {readOnly.map((f) => (
            <div key={f.name}>
              <dt>{f.label}</dt>
              <dd>{f.type === 'timestamp' && typeof row[f.name] === 'string' ? fmtTime(row[f.name] as string) : String(row[f.name] ?? '\u2014')}</dd>
            </div>
          ))}
        </dl>
      )}
      {id && def.actions.map((a) => <ActionPanel key={a} def={def} id={id} action={a} />)}
    </section>
  );
}

interface ActionSample {
  sourceId?: string;
  probe?: { city?: string | null; network?: string | null };
  status?: string;
  reached?: boolean | null;
  lossPct?: number | null;
  rttAvgMs?: number | null;
  measuredAt?: string;
}

/** Runs a resource action (e.g. test) and polls its result when the server returns a request id. */
function ActionPanel({ def, id, action }: { def: ResourceDefinition; id: string; action: string }) {
  const [state, setState] = useState<{ phase: 'idle' | 'running' | 'done' | 'error'; result?: Record<string, Json>; error?: string }>({ phase: 'idle' });
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );

  const run = async () => {
    setState({ phase: 'running' });
    try {
      const accepted = (await adminResource.action(def.name, id, action)) as Record<string, Json> | null;
      const requestId = accepted && typeof accepted.requestId === 'string' ? accepted.requestId : null;
      if (!requestId) return setState({ phase: 'done', result: accepted ?? {} });
      for (let i = 0; i < POLL_LIMIT && live.current; i++) {
        const r = (await adminResource.actionResult(def.name, id, action, requestId)) as Record<string, Json>;
        if (r.status !== 'pending') return live.current && setState({ phase: r.status === 'failed' ? 'error' : 'done', result: r, error: r.status === 'failed' ? `The ${action} failed.` : undefined });
        setState({ phase: 'running', result: r });
        await new Promise((res) => setTimeout(res, POLL_MS));
      }
      if (live.current) setState({ phase: 'error', error: `No result yet for request ${requestId}; check again later.` });
    } catch (err) {
      if (live.current) setState({ phase: 'error', error: errorText(err as Error) });
    }
  };

  const samples = (state.result?.samples ?? []) as unknown as ActionSample[];
  const label = action.charAt(0).toUpperCase() + action.slice(1);
  return (
    <section class="card action-panel" aria-labelledby={`action-${action}`}>
      <h2 id={`action-${action}`}>{label}</h2>
      {action === 'test' && <p class="muted">Runs a one-off measurement from three sources. Results appear here; they are not used for baselines.</p>}
      <button type="button" class="button" onClick={() => void run()} disabled={state.phase === 'running'}>
        {state.phase === 'running' ? `${label} running…` : `Run ${action}`}
      </button>
      <div aria-live="polite">
        {state.phase === 'running' && <p role="status">Waiting for results…</p>}
        {state.phase === 'error' && (
          <p class="form-error" role="alert">
            {state.error}
          </p>
        )}
        {state.phase === 'done' && samples.length === 0 && <p role="status">Done.</p>}
        {samples.length > 0 && (
          <table class="data-table">
            <caption>{label} results</caption>
            <thead>
              <tr>
                <th scope="col">Source</th>
                <th scope="col">Result</th>
                <th scope="col">Loss</th>
                <th scope="col">RTT</th>
              </tr>
            </thead>
            <tbody>
              {samples.map((s, i) => (
                <tr key={i}>
                  <td>{[s.probe?.city, s.probe?.network].filter(Boolean).join(' \u00b7 ') || s.sourceId}</td>
                  <td>{s.status !== 'ok' ? `no result (${s.status})` : s.reached ? '\u2713 reached' : '\u2715 not reached'}</td>
                  <td>{fmtPct(s.lossPct)}</td>
                  <td>{fmtMs(s.rttAvgMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
