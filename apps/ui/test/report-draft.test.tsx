import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import axe from 'axe-core';
import { api, type ReportDraft } from '@routemon/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createMockServer } from '../mock/server';
import { hashOf, mockData, renderApp } from './helpers';

vi.mock('../src/charts/echarts', () => import('./fake-echarts'));

/*
 * The post-window report draft under the report data: the four states (none, draft, approved,
 * incomplete), the approve flow for admins only, and draft text rendered as text, never HTML.
 */

const data = mockData();
const campaign = data.campaigns[0]!.id;
const region = data.regions.find((r) => data.samples.some((s) => s.regionId === r.id))!;
const later = data.regions.find((r) => r.campaignId === campaign && Date.parse(r.windowStart) > Date.parse(data.now))!;
const reportHash = (r = region) => hashOf('/report', { campaign, wave: r.windowStart.slice(0, 10) });
const draftPath = (r = region) => `/api/regions/${encodeURIComponent(r.id)}/report/draft`;
const approvePath = (r = region) => `/api/admin/report-drafts/${encodeURIComponent(r.id)}/approve`;

const XSS = '<img src=x onerror="window.__pwned=1">';

function draftOf(over: Partial<ReportDraft> = {}, sections: Partial<ReportDraft['sections']> = {}): ReportDraft {
  return {
    kind: 'report',
    version: 1,
    status: 'draft',
    approvedBy: null,
    approvedAt: null,
    regionId: region.id,
    campaignId: region.campaignId,
    windowEnd: region.windowEnd,
    generatedAt: data.now,
    templateVersion: 'report-v1',
    complete: true,
    input: { regionId: region.id },
    sections: {
      summary: 'The region moved to its new origin.',
      timeline: [{ at: region.windowStart, text: 'Window opened.' }],
      impactBySource: [{ sourceId: data.sources[0]!.id, metro: 'Frankfurt', eventTypes: ['LOSS'], peakLossPct: 12, durationMinutes: 9 }],
      openQuestions: ['Why did one peer lag?'],
      ...sections,
    },
    markdown: '# Post-window report\n\n## Summary\n\nThe region moved to its new origin.\n',
    ...over,
  };
}

const panel = async () => {
  const heading = await screen.findByRole('heading', { name: new RegExp(`^Report draft: `) });
  return heading.closest('section')! as HTMLElement;
};

describe('mock server: report draft routes', () => {
  it('serves a draft for a region the scenario has reached and 404 for a later one', async () => {
    const server = createMockServer(mockData());
    const res = await server.handle({ method: 'GET', url: draftPath() });
    expect(res.status).toBe(200);
    const body = api.ReportDraftResponse.parse(res.body);
    expect(body.draft).toMatchObject({ regionId: region.id, status: 'draft', approvedBy: null, approvedAt: null });
    // The fixture stops inside the window, so the draft is incomplete, as the real rule says.
    expect(body.draft.complete).toBe(false);
    expect(body.draft.markdown).not.toMatch(/approved/i);
    expect((await server.handle({ method: 'GET', url: draftPath(later) })).status).toBe(404);
    expect((await server.handle({ method: 'POST', url: approvePath(later) })).status).toBe(404);
  });

  it('approve sets status, approver from the caller and time; audited once; a viewer gets 403', async () => {
    const d = mockData();
    const viewer = createMockServer(d, { role: 'viewer' });
    expect((await viewer.handle({ method: 'POST', url: approvePath() })).status).toBe(403);
    const admin = createMockServer(d, { user: 'ops@example.net' });
    const audits = d.audit.length;
    const res = await admin.handle({ method: 'POST', url: approvePath(), body: { approvedBy: 'someone-else@example.net' } });
    expect(res.status).toBe(200);
    expect(api.ReportDraftResponse.parse(res.body).draft).toMatchObject({ status: 'approved', approvedBy: 'ops@example.net', approvedAt: d.now });
    expect(d.audit[0]).toMatchObject({ action: 'update', resource: 'report-drafts', resourceId: region.id, before: { status: 'draft' } });
    const again = await admin.handle({ method: 'POST', url: approvePath() });
    expect(again.body).toEqual(res.body);
    expect(d.audit.length).toBe(audits + 1);
    expect((await viewer.handle({ method: 'GET', url: draftPath() })).body).toEqual(res.body);
  });
});

describe('report page: draft states', () => {
  it('none: a quiet line when the draft is not written yet', async () => {
    await renderApp({ hash: reportHash(), overrides: { [`GET ${draftPath()}`]: () => ({ status: 404, body: { error: { code: 'not_found', message: 'no report draft yet' } } }) } });
    const p = await panel();
    await within(p).findByText('Draft not written yet; it appears after the settle period.');
    expect(within(p).queryByRole('alert')).toBeNull();
    expect(within(p).queryByRole('button', { name: 'Approve draft' })).toBeNull();
  });

  it('draft: status from the fields, the four sections, a markdown download', async () => {
    await renderApp({ hash: reportHash(), mutate: (d) => (d.reportDrafts[region.id] = draftOf()) });
    const p = await panel();
    await within(p).findByText('Draft, not approved', { exact: false, selector: 'p' });
    expect(within(p).getByText('The region moved to its new origin.')).toBeTruthy();
    const timeline = within(p).getByRole('table', { name: 'Draft timeline' });
    expect(within(timeline).getByText('Window opened.')).toBeTruthy();
    const impact = within(p).getByRole('table', { name: 'Draft impact by source' });
    expect(within(impact).getByText('Frankfurt')).toBeTruthy();
    expect(within(p).getByText('Why did one peer lag?')).toBeTruthy();
    expect(within(p).queryByText(/Data incomplete/)).toBeNull();
    const link = await within(p).findByRole('link', { name: 'Download markdown' });
    expect(link.getAttribute('href')).toMatch(/^blob:/);
    expect(link.getAttribute('download')).toMatch(/^report-draft-[A-Za-z0-9._-]+\.md$/);
    // The report data's own status reads "provisional", so "draft" names only the written draft;
    // the region heading is the short region code and future AS, and no escape is shown as text.
    expect(screen.getByRole('heading', { name: /^[A-Z0-9]+ \(AS\d+\) .*provisional/ })).toBeTruthy();
    expect(document.body.textContent).not.toContain('\\u00b7');
  });

  it('approved: names the approver and the UTC time; no approve button', async () => {
    await renderApp({ hash: reportHash(), mutate: (d) => (d.reportDrafts[region.id] = draftOf({ status: 'approved', approvedBy: 'lead@example.net', approvedAt: '2027-01-11T09:00:00Z' })) });
    const p = await panel();
    await within(p).findByText(/Approved by lead@example\.net at 2027-01-11 09:00 UTC/);
    expect(within(p).queryByText(/not approved/)).toBeNull();
    expect(within(p).queryByRole('button', { name: 'Approve draft' })).toBeNull();
  });

  it('incomplete: complete false shows "Data incomplete" in text', async () => {
    await renderApp({ hash: reportHash(), mutate: (d) => (d.reportDrafts[region.id] = draftOf({ complete: false })) });
    const p = await panel();
    expect((await within(p).findAllByText(/Data incomplete/)).length).toBeGreaterThan(0);
  });

  it('a load error is shown with a retry, apart from the report data', async () => {
    await renderApp({ hash: reportHash(), overrides: { [`GET ${draftPath()}`]: () => ({ status: 500, body: { error: { code: 'internal', message: 'boom' } } }) } });
    const p = await panel();
    expect(await within(p).findByRole('alert')).toBeTruthy();
    expect(within(p).getByRole('button', { name: /Retry|Try again/ })).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Prefixes' })).toBeTruthy();
  });
});

describe('report page: approve', () => {
  it('a viewer sees no approve button', async () => {
    await renderApp({ hash: reportHash(), role: 'viewer' });
    const p = await panel();
    await within(p).findByText('Draft, not approved', { exact: false, selector: 'p' });
    expect(within(p).queryByRole('button', { name: 'Approve draft' })).toBeNull();
  });

  it('an admin approves through a confirm step against the mock', async () => {
    const { server } = await renderApp({ hash: reportHash(), user: 'ops@example.net' });
    const p = await panel();
    fireEvent.click(await within(p).findByRole('button', { name: 'Approve draft' }));
    // Nothing is sent until the confirm step; cancel goes back.
    expect(server.requests.some((r) => r.method === 'POST')).toBe(false);
    fireEvent.click(within(p).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await within(p).findByRole('button', { name: 'Approve draft' }));
    const confirm = within(p).getByRole('button', { name: 'Confirm approval' });
    expect(document.activeElement).toBe(confirm);
    fireEvent.click(confirm);
    await within(p).findByText(/Approved by ops@example\.net at .* UTC/);
    expect(server.requests.filter((r) => r.method === 'POST' && r.path === approvePath())).toHaveLength(1);
    expect(within(p).queryByRole('button', { name: /Approve draft|Confirm approval/ })).toBeNull();
    expect(server.data.reportDrafts[region.id]).toMatchObject({ status: 'approved', approvedBy: 'ops@example.net' });
  });

  it('the confirm button is disabled while pending and errors are shown', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await renderApp({
      hash: reportHash(),
      overrides: {
        [`POST ${approvePath()}`]: async () => {
          await gate;
          return { status: 403, body: { error: { code: 'forbidden', message: 'admin role required' } } };
        },
      },
    });
    const p = await panel();
    fireEvent.click(await within(p).findByRole('button', { name: 'Approve draft' }));
    fireEvent.click(within(p).getByRole('button', { name: 'Confirm approval' }));
    const pending = await within(p).findByRole('button', { name: /Approving/ });
    expect((pending as HTMLButtonElement).disabled).toBe(true);
    expect((within(p).getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
    release();
    const alert = await within(p).findByRole('alert');
    expect(alert.textContent).toMatch(/Approval failed: This needs the admin role/);
    expect((within(p).getByRole('button', { name: 'Confirm approval' }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(p).getByText(/Draft, not approved/, { selector: 'p' })).toBeTruthy();
  });
});

describe('draft and narrative text render as text, never HTML', () => {
  const w = window as unknown as { __pwned?: number };

  it('report draft sections', async () => {
    delete w.__pwned;
    await renderApp({
      hash: reportHash(),
      mutate: (d) =>
        (d.reportDrafts[region.id] = draftOf(
          { status: 'approved', approvedBy: `ops ${XSS}`, approvedAt: '2027-01-11T09:00:00Z', markdown: `# ${XSS}` },
          {
            summary: `Summary ${XSS}`,
            timeline: [{ at: region.windowStart, text: `Timeline ${XSS}` }],
            impactBySource: [{ sourceId: data.sources[0]!.id, metro: `Metro ${XSS}`, eventTypes: ['LOSS'], peakLossPct: 1, durationMinutes: 1 }],
            openQuestions: [`Question ${XSS}`],
          },
        )),
    });
    const p = await panel();
    for (const text of [`Summary ${XSS}`, `Timeline ${XSS}`, `Metro ${XSS}`, `Question ${XSS}`]) expect(await within(p).findByText(text)).toBeTruthy();
    expect(within(p).getByText(`ops ${XSS}`, { exact: false })).toBeTruthy();
    expect(p.querySelector('img')).toBeNull();
    expect(w.__pwned).toBeUndefined();
  });

  it('incident narratives in the list, the detail and the report', async () => {
    delete w.__pwned;
    const narrative = `Narrative ${XSS}`;
    const mutate = (d: ReturnType<typeof mockData>) => {
      for (const i of d.incidents) i.narrative = narrative;
    };
    const incident = data.incidents.find((i) => i.regionId === region.id)!;
    for (const hash of [hashOf('/incidents', { campaign }), hashOf(`/incidents/${encodeURIComponent(incident.id)}`, { campaign }), reportHash()]) {
      const { unmount } = await renderApp({ hash, mutate });
      const shown = await screen.findAllByText(narrative);
      expect(shown.length).toBeGreaterThan(0);
      expect(document.querySelector('main img')).toBeNull();
      unmount();
    }
    expect(w.__pwned).toBeUndefined();
  });
});

describe('accessibility', () => {
  async function audit() {
    const result = await axe.run(document.body, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      rules: { 'color-contrast': { enabled: false } },
    });
    return result.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`);
  }

  it('the report page with a draft and its confirm step passes axe', async () => {
    await renderApp({ hash: reportHash() });
    const p = await panel();
    await within(p).findByRole('link', { name: 'Download markdown' });
    expect(await audit()).toEqual([]);
    fireEvent.click(within(p).getByRole('button', { name: 'Approve draft' }));
    await within(p).findByRole('group', { name: 'Confirm approval' });
    expect(await audit()).toEqual([]);
  });

  it('the not-written-yet line passes axe', async () => {
    await renderApp({ hash: reportHash(later) });
    await screen.findByText('Draft not written yet; it appears after the settle period.', { exact: false });
    await waitFor(async () => expect(await audit()).toEqual([]));
  });
});
