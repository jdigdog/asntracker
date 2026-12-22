# Window-mode rehearsal on staging

A dress rehearsal of one migration window on **staging only**: one quiet region's window is moved
to a few hours from now, the worker runs it exactly as it will on 9 January (2-minute MTR rounds,
1-minute BGP polls, RIS Live listener open from window start minus the margin to window end plus
the margin), and the window is then moved back. Production is never touched.

Run it between 28 December and 4 January, so the enrichment deadline below still holds and the
staging baselines of the 9 January regions are not disturbed.

All commands run from `apps/worker/` (where `wrangler.toml` is), against the remote staging
database. Values in `settings` are JSON. Times are UTC, `YYYY-MM-DDTHH:MM:SSZ`.

```sh
cd apps/worker
D1="npx wrangler d1 execute routemon-staging --env staging --remote --command"
```

## 0. Preconditions

1. **Code on staging.** Staging deploys on every push to `main`. The stack PR 13 (stream listener
   wiring, contracts 1.2/1.3), enrichment (contracts 1.4) and the ASN directory (contracts 1.5)
   must be merged. The deploy job applies D1 migrations before it deploys, so
   `0003_baseline_path_basis.sql` runs then. Check:

   ```sh
   npx wrangler d1 migrations list routemon-staging --env staging --remote   # expect: no migrations to apply
   $D1 "SELECT name FROM pragma_table_info('baselines') WHERE name = 'path_basis'"   # expect one row
   ```

2. **Secrets on staging.** `GLOBALPING_TOKEN` and `RADAR_API_TOKEN` are set
   (`npx wrangler secret list --env staging`). Without the Radar token there is no BGP polling and
   no hop enrichment; RIS Live needs no token.

3. **First admin and DoH resolver.** Set `access.admin_emails` and `admin.resolver.doh_url` with
   the upserts in `README.md` ("First admin and the DoH resolver") before anything else, then
   confirm you can open the admin portal on the staging hostname.

4. **Enrichment is live early enough (hard deadline).** The detector builds a baseline on
   enriched paths only once a pair has `detect.baseline.min_enriched_samples` (48) baseline
   samples on enriched paths; below that it falls back to probe paths. Baseline cadence is hourly,
   so 48 samples take 48 hours, and the first regions freeze at **9 January 16:00Z** (17:00Z
   window start minus the 60-minute margin). Enrichment must therefore be deployed to production
   by about **5 January**, which leaves room for failed rounds and lookup budget hiccups. On
   staging, confirm it is enriching now:

   ```sh
   # Paths enriched since the deploy (expect nearly all of them)
   $D1 "SELECT COUNT(*) AS paths, SUM(enriched_at IS NOT NULL) AS enriched FROM paths WHERE first_seen_at >= '<deploy time>'"
   # Baselines built on enriched paths (grows as daily recomputes run)
   $D1 "SELECT path_basis, COUNT(*) FROM baselines GROUP BY path_basis"
   ```

   In the logs, `detector: enrichment is on but too few samples in the lookback are on enriched
   paths; path set built from probe paths` is expected for the first two days after the deploy
   and must have stopped for the 9 January regions by 8 January.

## 1. Choose the region

Pick a **quiet** region: few targets, no real window before 24 January (so its 24-hour settle
period and any frozen baselines cannot reach a real window), and not one of the 9 January
regions. A region from the 24 January or 31 January group fits.

```sh
$D1 "SELECT r.id, r.name, r.asn, r.window_start, r.window_end, r.enabled, COUNT(t.id) AS targets
     FROM regions r LEFT JOIN targets t ON t.region_id = r.id AND t.enabled = 1
     GROUP BY r.id ORDER BY r.window_start"
```

**Write down the region id and its original `window_start` and `window_end`.** You need them to
restore.

Check the probe budget can carry 2-minute rounds for that region on top of the hourly baseline:
`budget.globalping.hourly_cap` (seed: 3000). Rounds per hour in the window are
`targets x sources x 30`.

Also confirm whether staging and production share the probe account or the routing-data API
token. If they do, the rehearsal draws on the same quota as production's baseline accrual: 2-minute
MTR rounds and 1-minute BGP polls for the rehearsal region for about 4 hours (window plus margins
and settle start), plus hop-enrichment lookups. Check the remaining quota first, and keep the
rehearsal to one region.

## 2. Shift the window

Regions are not yet editable in the admin portal (the regions admin module is V2), so update the
row directly. Choose times so that:

- window start minus the margin (60 minutes) falls **on or after the next full hour**. The cron
  arms the stream listener only at `:00`; the listener then sets its own alarm for listen start.
  If listen start is earlier than the next `:00`, listening begins late, at that `:00`.
- the window is 2 hours, like the real ones.

Example, run at 10:20Z: window 12:00Z to 14:00Z, window watch (and listening) 11:00Z to 15:00Z.

```sh
REGION='<region id>'
$D1 "UPDATE regions SET window_start = '2026-12-29T12:00:00Z', window_end = '2026-12-29T14:00:00Z' WHERE id = '$REGION'"
# Record the change, since a direct write skips the admin audit trail
$D1 "INSERT INTO audit_log (at, user, role, action, resource, resource_id, before, after, reason)
     VALUES (strftime('%Y-%m-%dT%H:%M:%SZ','now'), '<you>', 'admin', 'update', 'regions', '$REGION',
     '{\"windowStart\":\"<original start>\",\"windowEnd\":\"<original end>\"}',
     '{\"windowStart\":\"2026-12-29T12:00:00Z\",\"windowEnd\":\"2026-12-29T14:00:00Z\"}',
     'window-mode rehearsal')"
```

Every module reads regions on each tick, so nothing needs redeploying.

## 3. What to watch

Logs, in a second terminal for the whole rehearsal:

```sh
npx wrangler tail --env staging --format pretty
# or narrowed: --search "bgp: stream"   --search "detector: "   --search "collector"
```

| When | Expect | Look for |
|---|---|---|
| The `:00` before listen start | listener armed, alarm set for listen start | no `bgp: arming the stream listener failed` |
| Listen start (window start - 60 min) | **RIS Live listener starts** | `bgp: stream connected` once, with `asns` = number of distinct region ASNs and `ranges` = number of published ranges |
| From listen start | BGP polls every minute for the region's prefixes (and for prefixes not yet mapped to a region) | `bgp: poll tick`; no `bgp: rate limited; polling paused` |
| From listen start | MTR rounds every 2 minutes for the region's targets | `collector: rounds enqueued`; no `collector: probe budget reached; cadence lowered`, no `collector: provider limits unavailable` |
| Throughout | enrichment working, fallbacks rare | `detector: campaign-range address enriched from the routing-table lookup` (fine, rate-limited to 5 lines per batch); `detector: enrichment skipped, sample keeps its probe path` should be rare |
| Window end + 60 min | **RIS Live listener stops** | `bgp: stream listener stopped` |
| Any time | no stream drops | no `bgp: stream closed; reconnecting`, no `bgp: stream coverage gap opened` |

D1 checks during the window (replace times):

```sh
# Samples at window cadence: about one per target and source every 2 minutes
$D1 "SELECT substr(measured_at, 1, 15) || '0' AS ten_min, mode, status, COUNT(*) FROM samples
     WHERE region_id = '$REGION' AND measured_at >= '2026-12-29T11:00:00Z'
     GROUP BY 1, 2, 3 ORDER BY 1"

# BGP state polls: one row per prefix per minute (a poll whose data time equals the last stored row is not stored)
$D1 "SELECT prefix, COUNT(*), MIN(polled_at), MAX(polled_at) FROM bgp_state
     WHERE polled_at >= '2026-12-29T11:00:00Z' GROUP BY prefix"

# Stream updates stored by the listener (only while listening)
$D1 "SELECT COUNT(*), MIN(observed_at), MAX(observed_at), COUNT(DISTINCT prefix) FROM bgp_updates
     WHERE observed_at >= '2026-12-29T11:00:00Z'"

# Coverage gaps (expect none, or only closed short ones)
$D1 "SELECT * FROM coverage_gaps WHERE started_at >= '2026-12-29T10:00:00Z' ORDER BY started_at"

# Baselines of the region frozen at window watch start
$D1 "SELECT b.frozen, b.path_basis, COUNT(*) FROM baselines b JOIN targets t ON t.id = b.target_id
     WHERE t.region_id = '$REGION' GROUP BY 1, 2"

# Events and incidents raised (a quiet region should raise few or none)
$D1 "SELECT type, severity, COUNT(*) FROM events WHERE region_id = '$REGION' AND occurred_at >= '2026-12-29T11:00:00Z' GROUP BY 1, 2"
$D1 "SELECT id, status, opened_at, closed_at FROM incidents WHERE region_id = '$REGION' AND opened_at >= '2026-12-29T11:00:00Z'"
```

A quiet region's ASN is not announced yet, so the stream mostly carries ordinary churn on the
published ranges; a low `bgp_updates` count is normal, zero rows over four hours is not.

**Listener status.** The listener answers `GET /status` (`campaignId`, `listening`, `connected`,
`buffered`, `nextAlarm`, `openGap`), but only through its Durable Object binding: no public or
admin route forwards to it yet, and wrangler cannot call a Durable Object directly. Until such a
route exists, use the log lines above (`bgp: stream connected` / `bgp: stream listener stopped`),
growing `bgp_updates` rows and the absence of open `stream` coverage gaps as the status.

The UI should show the region in window mode on the mesh and the region page, with samples
arriving every 2 minutes.

## 4. Restore

After `bgp: stream listener stopped` (window end + 60 minutes):

```sh
$D1 "UPDATE regions SET window_start = '<original start>', window_end = '<original end>' WHERE id = '$REGION'"
# Baselines frozen for the rehearsal stay frozen until unfrozen: the detector never unfreezes and
# never overwrites a frozen row. Unfreeze them so daily recomputes resume.
$D1 "UPDATE baselines SET frozen = 0 WHERE target_id IN (SELECT id FROM targets WHERE region_id = '$REGION')"
$D1 "INSERT INTO audit_log (at, user, role, action, resource, resource_id, before, after, reason)
     VALUES (strftime('%Y-%m-%dT%H:%M:%SZ','now'), '<you>', 'admin', 'update', 'regions', '$REGION',
     '{\"windowStart\":\"2026-12-29T12:00:00Z\",\"windowEnd\":\"2026-12-29T14:00:00Z\"}',
     '{\"windowStart\":\"<original start>\",\"windowEnd\":\"<original end>\"}',
     'window-mode rehearsal: restored')"
$D1 "SELECT id, window_start, window_end FROM regions WHERE id = '$REGION'"   # check
```

Restoring also ends settle mode for the region at once (settle is computed from the window).
Rehearsal events and incidents stay in staging; they are staging data only. Path-shift event ids
are keyed by target epoch and path, so a path first seen during the rehearsal is not raised again
on staging in the real window for that epoch; this does not affect production.

Baseline recomputes after the unfreeze read every sample before the next watch start, including
the rehearsal's window and settle samples. With the 14-day lookback
(`detect.baseline.lookback_days`), a rehearsal run on 4 January or earlier has dropped out of the
lookback before a 24 January watch start, so the real window's baseline is clean. Run it later
than that only for a region whose real window is at least 14 days after the rehearsal.

**Rescheduling a production window after its watch start** has the same two problems (frozen
baselines stay frozen, and window-mode samples flow into later recomputes). Until the detector
handles it, do not move a production window once watch start has passed. If you must, treat it as
a new epoch for the region's targets and check with the Lead first.

## 5. Pass / fail

- [ ] `bgp: stream connected` logged once, within a minute of window start - 60 min
- [ ] `bgp_updates` rows stored during listening only, none before or after
- [ ] `bgp: stream listener stopped` logged within a minute of window end + 60 min
- [ ] No open `stream` or `poll` coverage gap at the end; any gap closed within minutes
- [ ] BGP state polled every minute for the region's prefixes during window watch
- [ ] Samples for every target and source about every 2 minutes during window watch; no budget
      or provider-limit warnings
- [ ] Paths enriched (`enriched_at` set); fallback logs rare
- [ ] The region's baselines frozen at window watch start, unfrozen after restore
- [ ] No `queue message rejected`, `handler failed` or `cron hook failed` errors; dead-letter
      queue `routemon-dead-letter-staging` empty
- [ ] Window restored and the restore checked; audit rows written

Any failed item blocks the 9 January windows until fixed and rehearsed again.
