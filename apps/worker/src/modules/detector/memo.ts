import type { BgpState, LookupBudget, ModuleContext, Region, Source, Target, WatchedPrefix } from '@routemon/contracts';

/**
 * Per-invocation memo. The runtime builds one ModuleContext per queue batch or cron tick, so
 * configuration rows read here are shared by every message of a batch and dropped after it.
 * Admin edits therefore take effect on the next batch. Rejected loads are dropped, so a later
 * message of the batch reads again.
 */
interface Memo {
  targets: Map<string, Promise<Target | null>>;
  regions: Map<string, Promise<Region[]>>;
  sources: Map<string, Promise<Source[]>>;
  watched: Map<string, Promise<WatchedPrefix[]>>;
  states: Map<string, Promise<BgpState | null>>;
  /** Values of perBatch, per slot. Each inner map only holds values built for its slot. */
  slots: Map<object, Map<string, Promise<unknown>>>;
  budgets: Map<LookupKind, LookupBudget>;
  logged: Map<string, number>;
}

const memos = new WeakMap<ModuleContext, Memo>();

function memoOf(ctx: ModuleContext): Memo {
  let m = memos.get(ctx);
  if (!m) {
    m = { targets: new Map(), regions: new Map(), sources: new Map(), watched: new Map(), states: new Map(), slots: new Map(), budgets: new Map(), logged: new Map() };
    memos.set(ctx, m);
  }
  return m;
}

function once<K, V>(map: Map<K, Promise<V>>, key: K, load: () => Promise<V>): Promise<V> {
  let p = map.get(key);
  if (!p) {
    p = load();
    const mine = p;
    mine.catch(() => {
      if (map.get(key) === mine) map.delete(key);
    });
    map.set(key, p);
  }
  return p;
}

export const targetOf = (ctx: ModuleContext, id: string) => once(memoOf(ctx).targets, id, () => ctx.repos.targets.get(id));
export const regionsOf = (ctx: ModuleContext, campaignId: string) =>
  once(memoOf(ctx).regions, campaignId, () => ctx.repos.regions.listByCampaign(campaignId));
export const sourcesOf = (ctx: ModuleContext, campaignId: string) =>
  once(memoOf(ctx).sources, campaignId, () => ctx.repos.sources.list(campaignId));

/** Every watched prefix of the campaign, inactive ones included (their parent ranges still count). */
export const watchedOf = (ctx: ModuleContext, campaignId: string) =>
  once(memoOf(ctx).watched, campaignId, () => ctx.repos.watchedPrefixes.list(campaignId));

/** Latest BGP state of a prefix before `at`. */
export const latestStateOf = (ctx: ModuleContext, prefix: string, at: string) =>
  once(memoOf(ctx).states, `${prefix}@${at}`, () => ctx.repos.bgpStates.latest(prefix, at));

/**
 * A typed namespace for perBatch values. Declare one per kind of value at module scope; the slot
 * carries the value type, so every value stored under it has that type.
 */
export interface BatchSlot<V> {
  readonly name: string;
  /** Type marker only (never set): makes BatchSlot<A> and BatchSlot<B> distinct types. */
  readonly __value?: (v: V) => V;
}

export const batchSlot = <V>(name: string): BatchSlot<V> => ({ name });

/** One value per batch, slot and key, built on first use; a rejected build is dropped. */
export function perBatch<V>(ctx: ModuleContext, slot: BatchSlot<V>, key: string, build: () => Promise<V>): Promise<V> {
  const slots = memoOf(ctx).slots;
  let values = slots.get(slot);
  if (!values) {
    values = new Map();
    slots.set(slot, values);
  }
  // Sound: this map is only ever written here, by builds for `slot`, which return V.
  return once(values as Map<string, Promise<V>>, key, build);
}

/**
 * Origin and name lookups have separate budgets, so name lookups (annotations) can never spend
 * what origin lookups (path identity) need.
 */
export type LookupKind = 'origins' | 'names';

/** The batch's network lookup budget of one kind, created on first use with `max` lookups. */
export function lookupBudgetOf(ctx: ModuleContext, kind: LookupKind, max: number): LookupBudget {
  const budgets = memoOf(ctx).budgets;
  let b = budgets.get(kind);
  if (!b) {
    b = { remaining: max };
    budgets.set(kind, b);
  }
  return b;
}

/** True for the first `limit` calls per kind in a batch: bounds repetitive log lines. */
export function mayLog(ctx: ModuleContext, kind: string, limit: number): boolean {
  const m = memoOf(ctx);
  const n = (m.logged.get(kind) ?? 0) + 1;
  m.logged.set(kind, n);
  return n <= limit;
}
