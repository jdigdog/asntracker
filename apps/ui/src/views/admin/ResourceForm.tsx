import type { FieldSchema, Json, ResourceDefinition, Sample, api } from '@routemon/contracts';
import { useEffect, useRef, useState } from 'preact/hooks';
import { adminResource, ApiError, type Row } from '../../api/client';
import { useApp } from '../../app/context';
import { errorText, ViewState } from '../../components/ViewState';
import { fmtMs, fmtPct, fmtTime } from '../../lib/time';
import { FieldInput, fromFieldValue, mustGive, toFieldValue, useReferenceOptions, type FieldValue } from './fields';

/**
 * Polling an action result: start fast, back off to a slow steady interval, and stop polling on
 * its own after a while. The request id is kept, so "Check result" can ask again at any time;
 * the server decides when a request has failed (the real API allows the collector's fetch
 * attempts plus an hour of deferral).
 */
export const POLL = { firstMs: 1_000, factor: 2, maxMs: 30_000, autoForMs: 10 * 60_000 } as const;

/** Delay before poll number `n` (0-based). */
export const pollDelay = (n: number) => Math.min(POLL.firstMs * POLL.factor ** n, POLL.maxMs);

/**
 * The field that carries an override reason, when the resource declares one (targets:
 * overrideReason). It is shown in the override box, not with the other fields, and sent flat
 * under its own name, as the real targets handler reads it.
 */
const overrideFieldOf = (def: ResourceDefinition): FieldSchema | undefined => def.fields.find((f) => f.name === 'overrideReason' && !f.readOnly);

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
  const overrideField = overrideFieldOf(def);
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
        if (overrideField) setOverride({ needed: false, reason: String(r[overrideField.name] ?? '') });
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

  const creating = !id;
  const editable = def.fields.filter((f) => !f.readOnly && f !== overrideField);
  const readOnly = id ? def.fields.filter((f) => f.readOnly) : [];
  const storedReason = overrideField && row ? String(row[overrideField.name] ?? '') : '';
  // The box shows when the server asked for an override, or the row already carries one.
  const showOverride = override.needed || storedReason !== '';

  const submit = async (e: Event) => {
    e.preventDefault();
    setFormError(null);
    setNotice(null);
    const body: Record<string, unknown> = {};
    try {
      for (const f of editable) {
        const v = fromFieldValue(f, values[f.name] ?? '', mustGive(f, creating));
        if (id && row) {
          if (JSON.stringify(v) !== JSON.stringify(row[f.name] ?? null)) body[f.name] = v;
        } else if (v !== null) body[f.name] = v; // left empty: the server fills or nulls it
      }
    } catch (err) {
      setFormError((err as Error).message);
      return;
    }
    const reason = override.reason.trim();
    if (override.needed && reason.length < 3) {
      setFormError('Give a reason of at least 3 characters for the override.');
      return;
    }
    if (showOverride) {
      if (overrideField) {
        // One flat field, as the real API reads it; on edit only when it changed.
        if (creating ? reason !== '' : reason !== storedReason) body[overrideField.name] = reason === '' ? null : reason;
      } else if (reason !== '') body.override = { reason }; // the contract's TargetCreateRequest shape
    }
    if (id && Object.keys(body).length === 0) {
      setNotice('Nothing changed.');
      return;
    }
    setSaving(true);
    try {
      const saved = id ? await adminResource.update(def.name, id, body) : await adminResource.create(def.name, body);
      const savedId = String(saved[def.primaryKey] ?? id);
      setOverride({ needed: false, reason: overrideField ? String(saved[overrideField.name] ?? '') : '' });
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
            creating={creating}
            options={f.type === 'reference' ? refs.get(f.references ?? '') : undefined}
            onChange={(v) => setValues((x) => ({ ...x, [f.name]: v }))}
          />
        ))}
        {showOverride && (
          <fieldset class="override">
            <legend>Override with reason</legend>
            {override.needed ? (
              <p>The server refused this value but allows an override. Say why it is correct; the reason is stored with the item and in the audit log.</p>
            ) : (
              <p>This item is kept by an override. Change the reason here, or clear it once the override is no longer needed.</p>
            )}
            <label for="override-reason">
              {overrideField ? `${overrideField.label}` : 'Reason'}
              {override.needed ? ' (required)' : ''}
            </label>
            <textarea
              id="override-reason"
              name={overrideField?.name ?? 'override.reason'}
              rows={2}
              required={override.needed}
              aria-describedby={overrideField?.help ? 'override-reason-help' : undefined}
              value={override.reason}
              onInput={(e) => setOverride((o) => ({ ...o, reason: (e.target as HTMLTextAreaElement).value }))}
            />
            {overrideField?.help && (
              <p id="override-reason-help" class="help">
                {overrideField.help}
              </p>
            )}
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

/** An action result the panel can show as samples: the contract's test result shape. */
function testResultOf(r: Record<string, Json> | undefined): api.TestResultResponse | null {
  if (!r || typeof r.requestId !== 'string' || !Array.isArray(r.samples)) return null;
  if (r.status !== 'pending' && r.status !== 'finished' && r.status !== 'failed') return null;
  return r as unknown as api.TestResultResponse;
}

type Phase = 'idle' | 'starting' | 'waiting' | 'paused' | 'done' | 'failed' | 'error';

/**
 * Runs a resource action (e.g. test). When the server answers with a request id, polls its
 * result with back-off; after POLL.autoForMs it stops polling on its own but keeps the request
 * id, and "Check result" asks again.
 */
function ActionPanel({ def, id, action }: { def: ResourceDefinition; id: string; action: string }) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [requestId, setRequestId] = useState<string | null>(null);
  const [result, setResult] = useState<Record<string, Json> | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const live = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const generation = useRef(0);
  useEffect(
    () => () => {
      live.current = false;
      clearTimeout(timer.current);
    },
    [],
  );

  /** One result read; returns true while the request is still pending. */
  const check = async (rid: string, gen: number): Promise<boolean> => {
    const r = (await adminResource.actionResult(def.name, id, action, rid)) as Record<string, Json>;
    if (!live.current || gen !== generation.current) return false;
    setResult(r);
    setError(null);
    if (r.status === 'pending') return true;
    setPhase(r.status === 'failed' ? 'failed' : 'done');
    return false;
  };

  const poll = (rid: string, gen: number, n: number, startedAt: number) => {
    const delay = pollDelay(n);
    if (Date.now() + delay - startedAt > POLL.autoForMs) return setPhase('paused');
    timer.current = setTimeout(() => {
      check(rid, gen).then(
        (pending) => {
          if (pending && live.current && gen === generation.current) poll(rid, gen, n + 1, startedAt);
        },
        (err: Error) => {
          // A failed read does not lose the request: keep backing off.
          if (!live.current || gen !== generation.current) return;
          setError(errorText(err));
          poll(rid, gen, n + 1, startedAt);
        },
      );
    }, delay);
  };

  const run = async () => {
    clearTimeout(timer.current);
    const gen = ++generation.current;
    setPhase('starting');
    setResult(undefined);
    setError(null);
    setRequestId(null);
    try {
      const accepted = (await adminResource.action(def.name, id, action)) as Record<string, Json> | null;
      if (!live.current || gen !== generation.current) return;
      const rid = accepted && typeof accepted.requestId === 'string' ? accepted.requestId : null;
      if (!rid) {
        setResult(accepted ?? {});
        return setPhase('done');
      }
      setRequestId(rid);
      setPhase('waiting');
      poll(rid, gen, 0, Date.now());
    } catch (err) {
      if (live.current) {
        setError(errorText(err as Error));
        setPhase('error');
      }
    }
  };

  /** "Check result": ask now, and if still pending resume polling from the fast end. */
  const checkNow = async () => {
    if (!requestId) return;
    clearTimeout(timer.current);
    const gen = ++generation.current;
    setChecking(true);
    try {
      const pending = await check(requestId, gen);
      if (pending && live.current && gen === generation.current) {
        setPhase('waiting');
        poll(requestId, gen, 0, Date.now());
      }
    } catch (err) {
      if (live.current && gen === generation.current) {
        setError(errorText(err as Error));
        setPhase('paused');
      }
    } finally {
      if (live.current) setChecking(false);
    }
  };

  const test = testResultOf(result);
  const samples: Sample[] = test?.samples ?? [];
  const label = action.charAt(0).toUpperCase() + action.slice(1);
  const busy = phase === 'starting' || phase === 'waiting';
  return (
    <section class="card action-panel" aria-labelledby={`action-${action}`}>
      <h2 id={`action-${action}`}>{label}</h2>
      {action === 'test' && <p class="muted">Runs a one-off measurement from three sources. Results appear here; they are not used for baselines.</p>}
      <div class="button-row">
        <button type="button" class="button" onClick={() => void run()} disabled={busy}>
          {busy ? `${label} running…` : `Run ${action}`}
        </button>
        {requestId && (
          <button type="button" class="button" onClick={() => void checkNow()} disabled={checking}>
            {checking ? 'Checking…' : 'Check result'}
          </button>
        )}
      </div>
      {requestId && <p class="muted small">Request {requestId}</p>}
      <div aria-live="polite">
        {phase === 'starting' && <p role="status">Starting…</p>}
        {phase === 'waiting' && <p role="status">Waiting for results. Checking again with growing intervals.</p>}
        {phase === 'paused' && <p role="status">No result yet. Measurements can be deferred for up to an hour when the probe network is busy; use Check result to ask again.</p>}
        {phase === 'failed' && (
          <p class="form-error" role="alert">
            The {action} failed: no source returned a measurement.
          </p>
        )}
        {error && (
          <p class="form-error" role="alert">
            {error}
          </p>
        )}
        {phase === 'done' && samples.length === 0 && <p role="status">Done.</p>}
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
              {samples.map((s) => (
                <tr key={s.id}>
                  <td>{[s.probe.city, s.probe.network].filter(Boolean).join(' \u00b7 ') || s.sourceId}</td>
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
