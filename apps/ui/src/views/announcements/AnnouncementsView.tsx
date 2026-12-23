import type { AsnInfo, api } from '@routemon/contracts';
import { useEffect, useState } from 'preact/hooks';
import { useApp } from '../../app/context';
import { InfoTip } from '../../components/InfoTip';
import { ViewState } from '../../components/ViewState';
import { regionShortCode } from '../../lib/regions';
import { fmtPct, fmtTime } from '../../lib/time';

type Item = api.AsnAnnouncement;
type Sighting = Item['prefixes'][number];

const STATUS: Record<Item['status'], { label: string; glyph: string; description: string }> = {
  announcing: { label: 'Announced now', glyph: '\u2691', description: 'At its latest poll, at least one prefix has this ASN in its AS_PATH.' },
  withdrawn: { label: 'Seen, not now', glyph: '\u21ba', description: 'Seen on a prefix before, but no prefix shows it at its latest poll.' },
  not_seen: { label: 'Not seen yet', glyph: '\u2013', description: 'Never seen in any AS_PATH of a watched prefix.' },
};

const HOW =
  'Every watched prefix is polled for the routes route collectors see (every few minutes, every minute in a window). ' +
  "A region's new ASN counts as announced when it appears anywhere in an AS_PATH, as origin or upstream. " +
  'Prefixes the new ASNs originate outside the published ranges are looked up every few hours and added to the watch list. ' +
  'The flag on the tab shows while any new ASN is announced, and is outlined until you open this tab after a new announcement.';

/** Where each region's new ASN is announced now and has been, from the route poller. */
export function AnnouncementsView() {
  const { campaign, regions, announcements, asnDirectory, link } = useApp();
  const code = (i: Item) => {
    const r = regions.find((g) => g.id === i.regionId);
    return r ? regionShortCode(r.awsRegion) : '';
  };
  const { data, error } = announcements;
  const [names, setNames] = useState<ReadonlyMap<number, AsnInfo>>(new Map());

  // Opening the tab acknowledges what it shows: the flag stops being marked as new.
  useEffect(() => announcements.markSeen(), [announcements.markSeen]);

  useEffect(() => {
    if (!data) return;
    let live = true;
    asnDirectory.resolve(campaign.id, data.items.map((i) => i.asn)).then((m) => live && setNames(m));
    return () => {
      live = false;
    };
  }, [data, campaign.id, asnDirectory]);

  if (!data) {
    return (
      <div class="view view-announcements">
        <h1>ASN announcements</h1>
        {error ? <ViewState kind="error" error={error} onRetry={announcements.reload} /> : <ViewState kind="loading" title="Loading announcements…" />}
      </div>
    );
  }

  const announcing = data.items.filter((i) => i.status === 'announcing');
  const others = data.items.filter((i) => i.status !== 'announcing');

  return (
    <div class="view view-announcements">
      <div class="view-head">
        <h1>
          ASN announcements <InfoTip text={HOW} label="How announcements are detected" />
        </h1>
        <p>
          <span role="status">
            {announcing.length === 0
              ? `None of the ${data.items.length} new region ASNs is announced on a watched prefix.`
              : `${announcing.length} of ${data.items.length} new region ASNs ${announcing.length === 1 ? 'is' : 'are'} announced now.`}
          </span>{' '}
          Checked {fmtTime(data.at)}.
          {error && <span class="form-error"> The latest refresh failed; showing the previous answer.</span>}
        </p>
      </div>
      {data.truncated && <p class="notice">More sightings exist than this page reads; the oldest are not shown.</p>}

      {announcing.length > 0 && (
        <section aria-labelledby="ann-now">
          <h2 id="ann-now">Announced now</h2>
          <ol class="announcement-list">
            {announcing.map((i) => (
              <li key={i.asn}>
                <AnnouncementCard item={i} code={code(i)} name={names.get(i.asn)?.name ?? null} timelineHref={link('/timeline', { region: i.regionId })} />
              </li>
            ))}
          </ol>
        </section>
      )}

      <section aria-labelledby="ann-all">
        <h2 id="ann-all">{announcing.length > 0 ? 'Other region ASNs' : 'Region ASNs'}</h2>
        {others.length === 0 ? (
          <p>Every region ASN is announced.</p>
        ) : (
          <table class="data-table announcement-table">
            <caption class="visually-hidden">Region ASNs not announced now, by window start</caption>
            <thead>
              <tr>
                <th scope="col">Region</th>
                <th scope="col">ASN</th>
                <th scope="col">Status</th>
                <th scope="col">Window</th>
                <th scope="col">Last seen</th>
              </tr>
            </thead>
            <tbody>
              {others.map((i) => (
                <tr key={i.asn}>
                  <th scope="row">
                    <a href={link('/timeline', { region: i.regionId })}>{i.regionName}</a> <span class="muted">{code(i)}</span>
                  </th>
                  <td>
                    AS{i.asn}
                    {names.get(i.asn)?.name && <span class="muted"> {names.get(i.asn)!.name}</span>}
                  </td>
                  <td>
                    <StatusBadge status={i.status} />
                  </td>
                  <td>{fmtTime(i.window.start)}</td>
                  <td>{i.lastSeenAt ? fmtTime(i.lastSeenAt) : '\u2013'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function StatusBadge({ status }: { status: Item['status'] }) {
  const m = STATUS[status];
  return (
    <span class={`announce-badge announce-${status}`} title={m.description}>
      <span aria-hidden="true">{m.glyph}</span> {m.label}
    </span>
  );
}

function AnnouncementCard({ item, code, name, timelineHref }: { item: Item; code: string; name: string | null; timelineHref: string }) {
  const isLive = (p: Sighting) => p.goneAt === null && p.watched;
  const live = item.prefixes.filter(isLive);
  const gone = item.prefixes.filter((p) => !isLive(p));
  return (
    <article class="announcement-card">
      <header>
        <h3>
          AS{item.asn} {name && <span class="muted">{name}</span>}
        </h3>
        <StatusBadge status={item.status} />
      </header>
      <p>
        {item.regionName}{code && ` (${code})`}. First seen {fmtTime(item.firstSeenAt)}, window {fmtTime(item.window.start)}.{' '}
        <a href={timelineHref}>Open the region timeline</a>
      </p>
      <PrefixTable caption={`Prefixes showing AS${item.asn} now`} rows={live} />
      {gone.length > 0 && <PrefixTable caption={`Prefixes that showed AS${item.asn} before`} rows={gone} />}
    </article>
  );
}

function PrefixTable({ caption, rows }: { caption: string; rows: Sighting[] }) {
  const past = rows.some((r) => r.goneAt !== null || !r.watched);
  return (
    <table class="data-table announcement-prefixes">
      <caption>{caption}</caption>
      <thead>
        <tr>
          <th scope="col">Prefix</th>
          <th scope="col">Role</th>
          <th scope="col">Origin share</th>
          <th scope="col">First seen</th>
          <th scope="col">{past ? 'Gone at' : 'Last seen'}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.prefix}>
            <th scope="row">
              <code>{r.prefix}</code>
            </th>
            <td>{r.asOrigin ? 'Origin' : r.everAsOrigin ? 'In path (was origin)' : 'In path'}</td>
            <td>{r.peerShare === null ? '\u2013' : fmtPct(r.peerShare * 100)}</td>
            <td>{fmtTime(r.firstSeenAt)}</td>
            <td>{past ? (r.goneAt ? fmtTime(r.goneAt) : `No longer watched (last seen ${fmtTime(r.lastSeenAt)})`) : fmtTime(r.lastSeenAt)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
