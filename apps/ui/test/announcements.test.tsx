import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import type { api } from '@routemon/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashOf, mockData, renderApp } from './helpers';

vi.mock('../src/charts/echarts', () => import('./fake-echarts'));

/*
 * The ASN announcements tab: its alert flag in the header on every page, and the view.
 */
const data = mockData();
const campaign = data.campaigns[0]!.id;
const regions = data.regions.filter((r) => r.campaignId === campaign);
const [a, b, c] = [regions[0]!, regions[1]!, regions[2]!];
const KEY = 'GET /api/asn-announcements';

const entry = (r: typeof a, status: api.AnnouncementStatus, prefixes: api.AsnAnnouncement['prefixes'] = []): api.AsnAnnouncement => ({
  asn: r.asn,
  regionId: r.id,
  regionName: r.name,
  window: { start: r.windowStart, end: r.windowEnd },
  status,
  firstSeenAt: prefixes.map((p) => p.firstSeenAt).sort()[0] ?? null,
  lastSeenAt: prefixes.map((p) => p.lastSeenAt).sort().at(-1) ?? null,
  prefixes,
});
const sighting = (prefix: string, over: Partial<api.AsnAnnouncement['prefixes'][number]> = {}) => ({
  prefix, regionId: a.id, firstSeenAt: '2027-01-09T17:03:00Z', liveSince: '2027-01-09T17:03:00Z', lastSeenAt: '2027-01-09T17:09:00Z', asOrigin: true, everAsOrigin: true, peerShare: 0.82, goneAt: null, watched: true, ...over,
});

function body(over: Partial<api.AsnAnnouncementsResponse> = {}): api.AsnAnnouncementsResponse {
  return {
    campaignId: campaign,
    at: '2027-01-09T17:10:00Z',
    announcingCount: 1,
    latestFirstSeenAt: '2027-01-09T17:03:00Z',
    items: [
      entry(a, 'announcing', [
        sighting('192.0.2.0/24'),
        sighting('198.51.100.0/24', { asOrigin: false, everAsOrigin: false, peerShare: null, goneAt: '2027-01-09T17:08:00Z' }),
        sighting('192.0.2.128/25', { watched: false }),
      ]),
      entry(b, 'withdrawn', [sighting('203.0.113.0/24', { regionId: b.id, goneAt: '2027-01-09T16:00:00Z' })]),
      entry(c, 'not_seen'),
    ],
    truncated: false,
    ...over,
  };
}
const NONE = body({ announcingCount: 0, latestFirstSeenAt: null, items: [entry(a, 'not_seen'), entry(b, 'not_seen'), entry(c, 'not_seen')] });

const tab = () => screen.getByRole('link', { name: /^ASN announcements/ });

beforeEach(() => localStorage.clear());
afterEach(() => vi.useRealTimers());

describe('announcement flag on the tab header', () => {
  it('shows on other pages while a new ASN is announced, with the count in text', async () => {
    await renderApp({ hash: hashOf('/incidents', { campaign }), overrides: { [KEY]: () => ({ status: 200, body: body() }) } });
    const flag = await waitFor(() => within(tab()).getByTestId('announcement-flag'));
    expect(flag.textContent).toMatch(/1/);
    expect(tab().textContent).toMatch(/1 new ASN announced, new since you last looked/);
    expect(flag.classList.contains('nav-flag-new')).toBe(true);
  });

  it('is absent when no new ASN is announced', async () => {
    await renderApp({ hash: hashOf('/incidents', { campaign }), overrides: { [KEY]: () => ({ status: 200, body: NONE }) } });
    await screen.findByRole('list', { name: /newest first/ });
    await waitFor(() => expect(tab().getAttribute('href')).toMatch(/announcements/));
    expect(within(tab()).queryByTestId('announcement-flag')).toBeNull();
  });

  it('stops being marked new once the tab is opened, and is marked new again by a newer announcement', async () => {
    let current = body();
    await renderApp({ hash: hashOf('/announcements', { campaign }), overrides: { [KEY]: () => ({ status: 200, body: current }) } });
    await screen.findByRole('heading', { name: 'Announced now' });
    await waitFor(() => expect(within(tab()).getByTestId('announcement-flag').classList.contains('nav-flag-new')).toBe(false));
    expect(tab().textContent).not.toMatch(/new since/);

    current = body({ announcingCount: 2, latestFirstSeenAt: '2027-01-09T17:30:00Z' });
    window.location.hash = hashOf('/incidents', { campaign });
    await screen.findByRole('list', { name: /newest first/ });
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(tab().textContent).toMatch(/2 new ASNs announced, new since you last looked/));
  });

  it('a failed refresh keeps the flag', async () => {
    let fail = false;
    await renderApp({
      hash: hashOf('/incidents', { campaign }),
      overrides: { [KEY]: () => (fail ? { status: 500, body: { error: { code: 'internal', message: 'boom' } } } : { status: 200, body: body() }) },
    });
    await waitFor(() => within(tab()).getByTestId('announcement-flag'));
    fail = true;
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((r) => setTimeout(r, 20));
    expect(within(tab()).getByTestId('announcement-flag')).toBeTruthy();
  });
});

describe('announcements view', () => {
  it('lists announced ASNs with their prefixes, then the rest by status', async () => {
    await renderApp({ hash: hashOf('/announcements', { campaign }), overrides: { [KEY]: () => ({ status: 200, body: body() }) } });
    await screen.findByRole('heading', { name: 'Announced now' });
    expect(screen.getByRole('status').textContent).toMatch(/1 of 3 new region ASNs is announced now/);
    const now = screen.getByRole('table', { name: `Prefixes showing AS${a.asn} now` });
    expect(within(now).getByText('192.0.2.0/24')).toBeTruthy();
    expect(within(now).getByText('Origin')).toBeTruthy();
    expect(within(now).getByText('82%')).toBeTruthy();
    const before = screen.getByRole('table', { name: `Prefixes that showed AS${a.asn} before` });
    expect(within(before).getByText('198.51.100.0/24')).toBeTruthy();
    expect(within(before).getByText('In path')).toBeTruthy();
    expect(within(before).getByText(/No longer watched/)).toBeTruthy();
    expect(within(now).queryByText('192.0.2.128/25')).toBeNull();
    const rest = screen.getByRole('table', { name: /not announced now/ });
    const rows = within(rest).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringMatching(/Seen, not now/), expect.stringMatching(/Not seen yet/)]);
    // Region links open the timeline for that region.
    const link = within(rows[0]!).getByRole('link', { name: b.name });
    expect(link.getAttribute('href')).toMatch(new RegExp(`^#/timeline\\?.*region=${encodeURIComponent(b.id)}`));
  });

  it('says so when no new ASN is announced', async () => {
    await renderApp({ hash: hashOf('/announcements', { campaign }), overrides: { [KEY]: () => ({ status: 200, body: NONE }) } });
    await screen.findByRole('heading', { name: 'Region ASNs' });
    expect(screen.getByRole('status').textContent).toMatch(/None of the 3 new region ASNs is announced/);
    expect(screen.queryByRole('heading', { name: 'Announced now' })).toBeNull();
  });

  it('shows an error with retry when the first load fails', async () => {
    let fail = true;
    await renderApp({
      hash: hashOf('/announcements', { campaign }),
      overrides: { [KEY]: () => (fail ? { status: 500, body: { error: { code: 'internal', message: 'boom' } } } : { status: 200, body: body() }) },
    });
    const retry = await screen.findByRole('button', { name: /Retry|Try again/ });
    fail = false;
    fireEvent.click(retry);
    await screen.findByRole('heading', { name: 'Announced now' });
  });

  it('renders against the mock server data', async () => {
    await renderApp({ hash: hashOf('/announcements', { campaign }) });
    await screen.findByRole('heading', { name: /Region ASNs|Other region ASNs/ });
  });
});
