import type { Region, ReportDraft } from '@routemon/contracts';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ApiError, call } from '../../api/client';
import { useApp } from '../../app/context';
import { errorText, ViewState } from '../../components/ViewState';
import { regionLabel } from '../../lib/regions';
import { fmtDuration, fmtPct, fmtTime } from '../../lib/time';
import { useAsync } from '../../lib/useAsync';
import { EVENT_LABEL } from '../timeline/model';

/** The draft, or null when the API answers 404 (not written until the settle period ends). */
async function loadDraft(regionId: string, signal: AbortSignal): Promise<ReportDraft | null> {
  try {
    return (await call('getRegionReportDraft', { path: { regionId }, signal })).draft;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

/** File name for the markdown download: region id and window end, safe on every file system. */
export const draftFileName = (d: ReportDraft) => `report-draft-${`${d.regionId}-${d.windowEnd.slice(0, 16)}`.replace(/[^A-Za-z0-9._-]+/g, '-')}.md`;

/**
 * The post-window report draft of one region, under the report data. All draft text is plain
 * text and goes into the DOM as text nodes (never as HTML); the markdown is offered as a file,
 * not rendered. Status comes from the fields, since the markdown carries none.
 */
export function ReportDraftPanel({ region }: { region: Region }) {
  const { isAdmin } = useApp();
  const loaded = useAsync((signal) => loadDraft(region.id, signal), [region.id]);
  const [approved, setApproved] = useState<ReportDraft | null>(null);
  const headingId = `draft-${region.id}`;
  const draft = approved && approved.regionId === region.id ? approved : loaded.data;

  return (
    <section class="card report-draft" aria-labelledby={headingId}>
      <h2 id={headingId}>Report draft: {regionLabel(region)}</h2>
      {loaded.status === 'loading' && draft === undefined && <ViewState kind="loading" title="Loading the report draft\u2026" />}
      {loaded.status === 'error' && <ViewState kind="error" title="The report draft could not be loaded" error={loaded.error} onRetry={loaded.reload} />}
      {loaded.status !== 'error' && draft === null && <p class="muted">Draft not written yet; it appears after the settle period.</p>}
      {loaded.status !== 'error' && draft && <DraftBody draft={draft} canApprove={isAdmin} onApproved={setApproved} regionName={regionLabel(region)} />}
    </section>
  );
}

function DraftBody({ draft, canApprove, onApproved, regionName }: { draft: ReportDraft; canApprove: boolean; onApproved: (d: ReportDraft) => void; regionName: string }) {
  const s = draft.sections;
  const href = useBlobUrl(draft.markdown);
  return (
    <>
      <p class="draft-status" data-status={draft.status}>
        {draft.status === 'approved' ? (
          <>
            <span class="tag tag-approved">{'\u2713 Approved'}</span> Approved by {draft.approvedBy ?? 'unknown'} at {fmtTime(draft.approvedAt)}.
          </>
        ) : (
          <>
            <span class="tag tag-draft">{'\u270e Draft, not approved'}</span> Draft, not approved. Check it against the report data above before approving.
          </>
        )}
        {!draft.complete && (
          <>
            {' '}
            <span class="tag tag-incomplete">{'\u26a0 Data incomplete'}</span> Data incomplete: the settle period was not over, data was truncated or an incident was still
            open when the draft was written.
          </>
        )}
      </p>
      <p class="muted">
        Generated {fmtTime(draft.generatedAt)} from template {draft.templateVersion}, for the window ending {fmtTime(draft.windowEnd)}.
      </p>

      <h3>Summary</h3>
      <p class="draft-text">{s.summary}</p>

      <table class="data-table">
        <caption>Draft timeline</caption>
        <thead>
          <tr>
            <th scope="col">Time (UTC)</th>
            <th scope="col">What happened</th>
          </tr>
        </thead>
        <tbody>
          {s.timeline.length === 0 && (
            <tr>
              <td colSpan={2}>No timeline entries.</td>
            </tr>
          )}
          {s.timeline.map((t, i) => (
            <tr key={`${t.at}-${i}`}>
              <td>{fmtTime(t.at)}</td>
              <td class="draft-text">{t.text}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <table class="data-table">
        <caption>Draft impact by source</caption>
        <thead>
          <tr>
            <th scope="col">Source</th>
            <th scope="col">Events</th>
            <th scope="col">Peak loss</th>
            <th scope="col">Duration</th>
          </tr>
        </thead>
        <tbody>
          {s.impactBySource.length === 0 && (
            <tr>
              <td colSpan={4}>No source saw an event.</td>
            </tr>
          )}
          {s.impactBySource.map((a) => (
            <tr key={a.sourceId}>
              <td>{a.metro}</td>
              <td>{a.eventTypes.map((t) => EVENT_LABEL[t] ?? t).join(', ')}</td>
              <td>{fmtPct(a.peakLossPct)}</td>
              <td>{fmtDuration(a.durationMinutes)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3>Open questions</h3>
      {s.openQuestions.length === 0 ? (
        <p class="muted">None.</p>
      ) : (
        <ul class="draft-questions">
          {s.openQuestions.map((q, i) => (
            <li key={i} class="draft-text">
              {q}
            </li>
          ))}
        </ul>
      )}

      <div class="button-row no-print">
        {href && (
          <a class="button" href={href} download={draftFileName(draft)}>
            Download markdown
          </a>
        )}
        {canApprove && draft.status !== 'approved' && <ApproveControl regionId={draft.regionId} regionName={regionName} onApproved={onApproved} />}
      </div>
    </>
  );
}

/** Object URL of the markdown as a file; revoked when the text changes or the panel goes. */
function useBlobUrl(text: string): string | null {
  const [href, setHref] = useState<string | null>(null);
  useEffect(() => {
    if (typeof URL.createObjectURL !== 'function') return undefined;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    setHref(url);
    return () => {
      setHref(null);
      URL.revokeObjectURL(url);
    };
  }, [text]);
  return href;
}

/** "Approve draft", then a confirm step; disabled while the request runs; errors shown inline. */
function ApproveControl({ regionId, regionName, onApproved }: { regionId: string; regionName: string; onApproved: (d: ReportDraft) => void }) {
  const [step, setStep] = useState<'idle' | 'confirm' | 'pending'>('idle');
  const [error, setError] = useState<string | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  const prevStep = useRef(step);

  useEffect(() => {
    if (step === 'confirm' && prevStep.current === 'idle') confirmRef.current?.focus();
    if (step === 'idle' && prevStep.current === 'confirm') startRef.current?.focus();
    prevStep.current = step;
  }, [step]);

  const approve = async () => {
    setStep('pending');
    setError(null);
    try {
      const res = await call('approveReportDraft', { path: { regionId } });
      onApproved(res.draft);
    } catch (e) {
      setError(errorText(e as Error));
      setStep('confirm');
    }
  };

  if (step === 'idle')
    return (
      <button type="button" class="button button-primary" ref={startRef} onClick={() => setStep('confirm')}>
        Approve draft
      </button>
    );

  const pending = step === 'pending';
  return (
    <div class="approve-confirm" role="group" aria-label="Confirm approval">
      <p>
        Approve the report draft for {regionName}? You are recorded as the approver, and the change is audited.
      </p>
      <div class="button-row">
        <button type="button" class="button button-primary" ref={confirmRef} disabled={pending} aria-busy={pending} onClick={() => void approve()}>
          {pending ? 'Approving\u2026' : 'Confirm approval'}
        </button>
        <button type="button" class="button" disabled={pending} onClick={() => { setError(null); setStep('idle'); }}>
          Cancel
        </button>
      </div>
      {error && (
        <p class="form-error" role="alert">
          Approval failed: {error}
        </p>
      )}
    </div>
  );
}
