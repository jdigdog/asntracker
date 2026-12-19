import {
  EVENT_SEVERITY,
  api,
  makeMessage,
  targetId as makeTargetId,
  type Campaign,
  type Json,
  type ResourceDefinition,
  type ResourceRow,
  type Sample,
  type Target,
} from '@routemon/contracts';
import { z } from 'zod';
import { conflict, notFound, unprocessable, type RequestSettings } from './http';
import { inRanges, isIpLiteral, ResolveError, type HostResolver } from './net';
import type { AdminResource, HookContext, Prepared } from './resources';

/**
 * The targets resource: probe targets (hostname or IP, region, protocol, port).
 *
 * - New targets start in learning; the detector promotes them.
 * - The host must resolve, and every address must lie inside the campaign's published ranges
 *   unless an override reason is given.
 * - Changing host, protocol or port bumps baselineEpoch (a new baseline), puts the target back
 *   in learning and writes a TARGET_CHANGED timeline marker.
 * - Delete retires a target that has samples (or other rows pointing at it) and removes one
 *   that has none.
 * - The test action asks the collector for a one-off measurement from three sources.
 */

/** Sources asked for a test measurement. */
export const TEST_SOURCE_COUNT = 3;

/**
 * How long a test request may stay without a measurement row before it is reported failed: the
 * collector's fetch attempts plus the hour it may defer an ad hoc request when rate limited.
 */
const ADHOC_DEFERRAL_MS = 60 * 60_000;

const ro = { readOnly: true, required: true, filterable: false } as const;

export const TARGETS_DEFINITION: ResourceDefinition = {
  name: 'targets',
  title: 'Targets',
  table: 'targets',
  primaryKey: 'id',
  idStrategy: 'client',
  fields: [
    { name: 'id', column: 'id', type: 'string', label: 'Id', ...ro, listed: false },
    { name: 'host', column: 'host', type: 'string', label: 'Hostname or IP', required: true, readOnly: false, listed: true, filterable: true },
    { name: 'regionId', column: 'region_id', type: 'reference', label: 'Region', required: true, readOnly: false, listed: true, filterable: true, references: 'regions' },
    { name: 'campaignId', column: 'campaign_id', type: 'reference', label: 'Campaign', ...ro, listed: false, filterable: true, references: 'campaigns' },
    {
      name: 'probeType', column: 'probe_type', type: 'enum', label: 'Probe', required: true, readOnly: false, listed: false, filterable: false,
      options: ['mtr', 'ping'], help: "Defaults to the campaign's default probe.",
    },
    {
      name: 'protocol', column: 'protocol', type: 'enum', label: 'Protocol', required: true, readOnly: false, listed: true, filterable: true,
      options: ['TCP', 'UDP', 'ICMP'], default: 'TCP', help: "Defaults to the campaign's default probe.",
    },
    {
      name: 'port', column: 'port', type: 'integer', label: 'Port', required: false, readOnly: false, listed: true, filterable: false,
      default: 3478, help: 'Required for TCP and UDP; empty for ICMP.',
    },
    { name: 'enabled', column: 'enabled', type: 'boolean', label: 'Enabled', required: true, readOnly: false, listed: true, filterable: true, default: true },
    { name: 'state', column: 'state', type: 'enum', label: 'State', ...ro, listed: true, filterable: true, options: ['learning', 'active', 'retired'] },
    { name: 'label', column: 'label', type: 'string', label: 'Label', required: false, readOnly: false, listed: true, filterable: false },
    { name: 'notes', column: 'notes', type: 'text', label: 'Notes', required: false, readOnly: false, listed: false, filterable: false },
    {
      name: 'overrideReason', column: 'override_reason', type: 'string', label: 'Override reason', required: false, readOnly: false, listed: false,
      filterable: false, help: "Required when the host's address lies outside the campaign's published ranges.",
    },
    { name: 'baselineEpoch', column: 'baseline_epoch', type: 'integer', label: 'Baseline epoch', ...ro, listed: false },
    { name: 'stateChangedAt', column: 'state_changed_at', type: 'timestamp', label: 'State changed', ...ro, listed: false },
    { name: 'createdAt', column: 'created_at', type: 'timestamp', label: 'Created', ...ro, listed: false },
    { name: 'updatedAt', column: 'updated_at', type: 'timestamp', label: 'Updated', ...ro, listed: true },
  ],
  deletePolicy: {
    kind: 'retire-if-referenced',
    stateField: 'state',
    retiredValue: 'retired',
    referencedBy: [
      { table: 'samples', column: 'target_id' },
      { table: 'measurements', column: 'target_id' },
      { table: 'events', column: 'target_id' },
      { table: 'baselines', column: 'target_id' },
    ],
  },
  sort: { field: 'host', direction: 'asc' },
  exportLimit: 10000,
  actions: ['test'],
};

/** The contract request bodies, plus the flat overrideReason field the generic form sends. */
const overrideField = { overrideReason: z.string().min(3).nullable().optional() };
const CreateBody = api.TargetCreateRequest.extend(overrideField);
const UpdateBody = api.TargetUpdateRequest.extend(overrideField);
type CreateBody = z.infer<typeof CreateBody>;

export interface TargetsOptions {
  resolve: HostResolver;
}

const asTarget = (row: ResourceRow) => row as unknown as Target;

function overrideOf(input: Record<string, unknown>): string | null | undefined {
  const nested = (input.override as { reason?: string } | undefined)?.reason;
  if (nested !== undefined) return nested;
  return input.overrideReason as string | null | undefined;
}

function checkPort(protocol: Target['protocol'], port: number | null) {
  if (protocol === 'ICMP' && port !== null) throw unprocessable('port: must be empty for ICMP');
  if (protocol !== 'ICMP' && port === null) throw unprocessable(`port: required for ${protocol}`);
}

async function campaignOfRegion(regionId: string, h: HookContext): Promise<Campaign> {
  const region = await h.ctx.repos.regions.get(regionId);
  if (!region) throw unprocessable('regionId: no such region');
  const campaign = await h.ctx.repos.campaigns.get(region.campaignId);
  if (!campaign) throw unprocessable('regionId: region has no campaign');
  return campaign;
}

/**
 * Resolves the host and checks its addresses against the published ranges. Returns the
 * override reason to store: null when every address is inside the ranges.
 */
async function checkAddress(host: string, campaign: Campaign, reason: string | null, resolve: HostResolver, settings: RequestSettings): Promise<string | null> {
  let addresses: string[];
  if (isIpLiteral(host)) addresses = [host];
  else {
    try {
      addresses = await resolve(host, settings);
    } catch (e) {
      throw unprocessable(`host: could not be resolved (${e instanceof ResolveError ? e.message : 'lookup failed'})`);
    }
    if (addresses.length === 0) throw unprocessable('host: does not resolve');
  }
  const outside = addresses.filter((a) => !inRanges(campaign.publishedRanges, a));
  if (outside.length === 0) return null;
  if (!reason) throw unprocessable('host: address outside published ranges; set override with a reason');
  return reason;
}

const IDENTITY_FIELDS = ['host', 'protocol', 'port'] as const;
const identityChanged = (a: Target, b: Target) => IDENTITY_FIELDS.some((k) => a[k] !== b[k]);

export function targetsResource(options: TargetsOptions): AdminResource {
  return {
    definition: TARGETS_DEFINITION,
    createSchema: CreateBody as unknown as z.ZodType<Record<string, unknown>>,
    updateSchema: UpdateBody as unknown as z.ZodType<Record<string, unknown>>,

    async prepareCreate(raw, h): Promise<Prepared> {
      const input = raw as CreateBody;
      const campaign = await campaignOfRegion(input.regionId, h);
      const host = input.host.trim().toLowerCase();
      const protocol = input.protocol ?? campaign.defaultProbe.protocol;
      const port = input.port !== undefined ? input.port : protocol === 'ICMP' ? null : campaign.defaultProbe.port;
      checkPort(protocol, port);
      const reason = overrideOf(raw) ?? null;
      const overrideReason = await checkAddress(host, campaign, reason, options.resolve, h.settings);
      const target: Target = {
        id: makeTargetId(campaign.id, host, protocol, port),
        campaignId: campaign.id,
        regionId: input.regionId,
        host,
        probeType: input.probeType ?? campaign.defaultProbe.type,
        protocol,
        port,
        enabled: input.enabled ?? true,
        state: 'learning',
        label: input.label ?? null,
        notes: input.notes ?? null,
        overrideReason,
        baselineEpoch: 0,
        stateChangedAt: h.now,
        createdAt: h.now,
        updatedAt: h.now,
      };
      return { row: target as unknown as ResourceRow, reason: overrideReason };
    },

    async prepareUpdate(raw, beforeRow, h): Promise<Prepared> {
      const before = asTarget(beforeRow);
      const input = raw as z.infer<typeof UpdateBody>;
      const next: Target = { ...before };
      if (input.host !== undefined) next.host = input.host.trim().toLowerCase();
      if (input.regionId !== undefined) next.regionId = input.regionId;
      if (input.probeType !== undefined) next.probeType = input.probeType;
      if (input.protocol !== undefined) {
        next.protocol = input.protocol;
        if (input.protocol === 'ICMP' && input.port === undefined) next.port = null;
      }
      if (input.port !== undefined) next.port = input.port;
      if (input.enabled !== undefined) next.enabled = input.enabled;
      if (input.label !== undefined) next.label = input.label;
      if (input.notes !== undefined) next.notes = input.notes;
      checkPort(next.protocol, next.port);

      const campaign = await campaignOfRegion(next.regionId, h);
      if (campaign.id !== before.campaignId) throw unprocessable('regionId: region belongs to another campaign');
      const given = overrideOf(raw);
      if (next.host !== before.host || next.regionId !== before.regionId || given !== undefined) {
        // A new host needs a fresh reason; otherwise the stored one still applies.
        const reason = given !== undefined ? given : next.host === before.host ? before.overrideReason : null;
        next.overrideReason = await checkAddress(next.host, campaign, reason ?? null, options.resolve, h.settings);
      }
      if (identityChanged(before, next)) {
        next.baselineEpoch = before.baselineEpoch + 1;
        if (before.state !== 'retired') {
          next.state = 'learning';
          next.stateChangedAt = h.now;
        }
      }
      next.updatedAt = h.now;
      const patch: ResourceRow = {};
      for (const [k, v] of Object.entries(next)) if (k !== 'id' && v !== (before as unknown as Record<string, unknown>)[k]) patch[k] = v as Json;
      patch.updatedAt = h.now;
      return { row: patch, reason: next.overrideReason !== before.overrideReason ? next.overrideReason : null };
    },

    async afterUpdate(beforeRow, afterRow, h) {
      const before = asTarget(beforeRow);
      const after = asTarget(afterRow);
      if (!identityChanged(before, after)) return;
      const facts = (t: Target) => ({ host: t.host, protocol: t.protocol, port: t.port, baselineEpoch: t.baselineEpoch });
      await h.ctx.repos.events.insertIfAbsent({
        id: `target-changed:${after.id}:${after.baselineEpoch}`,
        campaignId: after.campaignId,
        type: 'TARGET_CHANGED',
        severity: EVENT_SEVERITY.TARGET_CHANGED,
        regionId: after.regionId,
        sourceId: null,
        targetId: after.id,
        prefix: null,
        occurredAt: h.now,
        detectedAt: h.now,
        before: { kind: 'target', id: after.id },
        after: { kind: 'target', id: after.id },
        detail: { before: facts(before), after: facts(after), by: h.identity.user },
        incidentId: null,
        ruleVersion: 0,
      });
    },

    async afterRemove(outcome, beforeRow, h) {
      if (outcome === 'deleted') return null;
      return h.ctx.repos.resources.update(TARGETS_DEFINITION, String(beforeRow.id), { stateChangedAt: h.now, updatedAt: h.now });
    },

    actions: {
      test: {
        async post(row, h) {
          const target = asTarget(row);
          if (target.state === 'retired') throw conflict('target is retired');
          const sources = (await h.ctx.repos.sources.list(target.campaignId))
            .filter((s) => s.fallbackFor === null && s.enabled)
            .sort((a, b) => Number(b.regionId === target.regionId) - Number(a.regionId === target.regionId) || a.rank - b.rank || a.id.localeCompare(b.id))
            .slice(0, TEST_SOURCE_COUNT)
            .map((s) => s.id);
          if (sources.length === 0) throw conflict('the campaign has no enabled sources');
          const requestId = newRequestId(h.ctx.clock.now().getTime());
          await h.ctx.bus.send(
            makeMessage('collect.requested', {
              id: `adhoc:${requestId}`,
              emittedAt: h.now,
              campaignId: target.campaignId,
              stage: 'create',
              mode: 'adhoc',
              reason: 'adhoc',
              targetIds: [target.id],
              sourceIds: sources,
              requestId,
            }),
          );
          return { status: 202, body: { requestId }, audit: { action: 'test', after: { requestId, sourceIds: sources } } };
        },

        async get(row, requestId, h) {
          const target = asTarget(row);
          const issuedAt = requestTime(requestId);
          if (issuedAt === null) throw notFound('no such test request');
          const measurements = (await h.ctx.repos.measurements.listByRequest(requestId)).filter((m) => m.targetId === target.id);
          const nowMs = h.ctx.clock.now().getTime();
          if (measurements.length === 0) {
            const timeoutMs = h.settings.get('collect.fetch_delay_seconds') * h.settings.get('collect.max_fetch_attempts') * 1000 + ADHOC_DEFERRAL_MS;
            return { requestId, status: nowMs - issuedAt > timeoutMs ? 'failed' : 'pending', samples: [] } satisfies api.TestResultResponse;
          }
          const samples: Sample[] = [];
          for (const m of measurements) {
            for (const sourceId of m.sourceIds) {
              const page = await h.ctx.repos.samples.listForPair(sourceId, target.id, { from: m.requestedAt, to: new Date(nowMs).toISOString() }, { limit: 50 });
              samples.push(...page.items.filter((s) => s.measurementId === m.id));
            }
          }
          const status = measurements.some((m) => m.status === 'pending') ? 'pending' : measurements.every((m) => m.status === 'failed') ? 'failed' : 'finished';
          return { requestId, status, samples } satisfies api.TestResultResponse;
        },
      },
    },
  };
}

/** Request ids carry their issue time so a request with no measurement yet can time out. */
export function newRequestId(nowMs: number): string {
  const rand = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `test-${nowMs.toString(36)}-${rand}`;
}

export function requestTime(requestId: string): number | null {
  const m = /^test-([0-9a-z]+)-[0-9a-f]{12}$/.exec(requestId);
  if (!m) return null;
  const ms = parseInt(m[1]!, 36);
  return Number.isFinite(ms) ? ms : null;
}
