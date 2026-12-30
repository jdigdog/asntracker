import { z } from 'zod';
import { IsoTimestamp, Json } from '../common';
import { DETECTOR_EVENT_TYPES } from './event';

const positiveInt = z.number().int().positive();
const positive = z.number().positive();
const ratio = z.number().min(0).max(1);

/**
 * Every known settings key and its value schema. Thresholds, cadences and the active detector
 * list are data, never constants in code. Values come from the seed file and
 * settings-defaults.json; admins edit them through /api/admin/settings.
 */
export const SettingsSchema = z
  .object({
    'cadence.baseline.mtr_minutes': positiveInt,
    'cadence.window.mtr_minutes': positiveInt,
    'cadence.window.margin_minutes': z.number().int().min(0),
    'cadence.settle.mtr_minutes': positiveInt,
    'cadence.settle.hours': z.number().int().min(0),
    'bgp.poll.baseline_minutes': positiveInt,
    'bgp.poll.window_minutes': positiveInt,
    'bgp.poll.settle_minutes': positiveInt,
    'bgp.watchlist.refresh_hours': positiveInt,
    'detect.baseline.min_share': ratio,
    'detect.loss.p95_plus_points': z.number().min(0),
    'detect.latency.p95_plus_ratio': z.number().min(0),
    'detect.incident.group_minutes': positiveInt,
    'detect.incident.close_quiet_minutes': positiveInt,
    'detect.active_rules': z.array(z.enum(DETECTOR_EVENT_TYPES)),
    'targets.learning_hours': z.number().int().min(0),
    'budget.globalping.hourly_cap': positiveInt,
    'ai.narrator.model': z.string().min(1),
    'ai.narrator.enabled': z.boolean(),
    // 1.6.0: narration and report tuning.
    /** Seconds to wait for one model reply. */
    'ai.narrator.timeout_seconds': positiveInt.default(30),
    'ai.narrator.max_tokens': positiveInt.default(256),
    'ai.narrator.temperature': z.number().min(0).max(2).default(0.2),
    /** Model calls per incident before the template sentence is stored. */
    'ai.narrator.attempts': positiveInt.default(2),
    /** Longest narrative accepted, in characters. */
    'ai.narrator.max_chars': positiveInt.default(700),
    /** Hours after settle end to wait for open incidents before writing an incomplete draft. */
    'ai.report.wait_hours': z.number().min(0).default(24),
    /** Days after settle end the report job keeps checking a region for its draft. */
    'ai.report.check_days': positiveInt.default(14),
    'api.max_range_hours': positive,
    'api.max_page_size': positiveInt,
    'collect.fetch_delay_seconds': positiveInt,
    'collect.max_fetch_attempts': positiveInt,
    // Keys added in 1.3.0 carry a default, so a deployment whose D1 predates them still parses.
    /** Emails that hold the admin role (compared case-insensitively). The first admin is set in D1 or the seed. */
    'access.admin_emails': z.array(z.email()).default([]),
    /** When true, read routes accept requests without an Access token. */
    'access.public_read': z.boolean().default(false),
    /** DNS-over-HTTPS endpoint for resolving target hostnames in admin; null allows IP literals only. */
    'admin.resolver.doh_url': z.url({ protocol: /^https$/ }).nullable().default(null),
    /** Ignore samples before this time when building loss baselines; null uses all history. */
    'detect.loss.baseline_since': IsoTimestamp.nullable().default(null),
    /** How far back baselines read samples. */
    'detect.baseline.lookback_days': positiveInt.default(14),
    // 1.4.0: hop enrichment.
    /** The campaign's own BGP state gives a watched address's origin only if polled this recently. */
    'enrich.own_state_max_age_minutes': positiveInt.default(360),
    /** Cached routing-table answers for addresses inside a campaign range are used only this fresh. */
    'enrich.campaign_range_max_age_minutes': positiveInt.default(5),
    /**
     * Origin lookups that may go to the network per 5 minutes in one isolate (the sample.ingested
     * consumer runs one batch at a time). Past it, enrichment is skipped until the window rolls.
     * A best-effort bound that keeps enrichment well inside the API quota it shares with BGP
     * polling; a new isolate starts a fresh window, and the 429 breaker is the hard guard.
     */
    'enrich.lookup.origins_per_5min': positiveInt.default(200),
    /** Name lookups that may go to the network per 5 minutes; past it, names stay empty. */
    'enrich.lookup.names_per_5min': positiveInt.default(100),
    /**
     * Enriched samples a pair needs in the lookback before its baseline path set is built from
     * enriched paths; below it the baseline stays on probe paths.
     */
    'detect.baseline.min_enriched_samples': positiveInt.default(48),
    // 1.8.0: public read.
    /**
     * ASN name lookups that /api/asns may send to the network per clock-aligned 5 minutes,
     * counted in D1 across every isolate. Cached names cost nothing. Past it, names stay null
     * until the window rolls, so public traffic cannot spend the API quota that BGP polling
     * and enrichment need.
     */
    'api.asn_names.lookups_per_5min': positiveInt.default(60),
    // 1.9.0: announcements of the campaign ASNs.
    /**
     * Campaign ASNs whose originated prefixes are looked up per baseline poll tick (rotating
     * through every region ASN), so a prefix a new ASN announces outside the published ranges is
     * added to the watch list. 0 turns the scan off.
     */
    'bgp.origin_scan.asns_per_tick': z.number().int().min(0).default(2),
    /** Most prefixes outside the published ranges the origin scan watches per ASN. They poll at baseline cadence. */
    'bgp.origin_scan.max_prefixes_per_asn': positiveInt.default(16),
    // 1.10.0: scheduled stream runs before the first window.
    /**
     * UTC times of day ("HH:MM") at which the stream listener also connects, but only before the
     * campaign's first window opens (first window start minus cadence.window.margin_minutes).
     * From then on it listens around windows only. An empty list turns the daily runs off.
     * A changed list reaches the listener at its next hourly arm, so set a new time over an hour ahead.
     */
    'bgp.stream.daily_runs_utc': z
      .array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM (UTC)'))
      .default(['04:00', '16:00']),
    /** How long each daily stream run lasts, in minutes. */
    'bgp.stream.daily_run_minutes': positiveInt.max(720).default(60),
  })
  .meta({ id: 'Settings' });
export type Settings = z.infer<typeof SettingsSchema>;
export type SettingKey = keyof Settings;
export const SETTING_KEYS = Object.keys(SettingsSchema.shape) as SettingKey[];

export const isSettingKey = (key: string): key is SettingKey => key in SettingsSchema.shape;

/** Validate one value for a known key. Throws on an invalid value. Undefined gives the key's default, if it has one. */
export function parseSetting<K extends SettingKey>(key: K, value: unknown): Settings[K] {
  return SettingsSchema.shape[key].parse(value) as Settings[K];
}

export const Setting = z
  .object({
    key: z.string().min(1),
    value: Json,
    updatedAt: IsoTimestamp,
    updatedBy: z.string().min(1),
  })
  .meta({ id: 'Setting' });
export type Setting = z.infer<typeof Setting>;
