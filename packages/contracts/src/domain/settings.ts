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
    'api.max_range_hours': positive,
    'api.max_page_size': positiveInt,
    'collect.fetch_delay_seconds': positiveInt,
    'collect.max_fetch_attempts': positiveInt,
  })
  .meta({ id: 'Settings' });
export type Settings = z.infer<typeof SettingsSchema>;
export type SettingKey = keyof Settings;
export const SETTING_KEYS = Object.keys(SettingsSchema.shape) as SettingKey[];

export const isSettingKey = (key: string): key is SettingKey => key in SettingsSchema.shape;

/** Validate one value for a known key. Throws on an invalid value. */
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
