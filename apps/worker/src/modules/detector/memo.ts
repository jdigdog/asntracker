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
  enrichers: Map<string, Promise<unknown>>;
  budget: LookupBudget | null;
  logged: Map<string, number>;
}

const memos = new WeakMap<ModuleContext, Memo>();

function memoOf(ctx: ModuleContext): Memo {
  let m = memos.get(ctx);
  if (!m) {
    m = { targets: new Map(), regions: new Map(), sources: new Map(), watched: new Map(), states: new Map(), enrichers: new Map(), budget: null, logged: new Map() };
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

/** One value per batch and key, built on first use; a rejected build is dropped. */
export const perBatch = <V>(ctx: ModuleContext, key: string, build: () => Promise<V>): Promise<V> =>
  once(memoOf(ctx).enrichers as Map<string, Promise<V>>, key, build);

/** The batch's network lookup budget, created on first use with `max` lookups. */
export function lookupBudgetOf(ctx: ModuleContext, max: number): LookupBudget {
  const m = memoOf(ctx);
  m.budget ??= { remaining: max };
  return m.budget;
}

/** True for the first `limit` calls per kind in a batch: bounds repetitive log lines. */
export function mayLog(ctx: ModuleContext, kind: string, limit: number): boolean {
  const m = memoOf(ctx);
  const n = (m.logged.get(kind) ?? 0) + 1;
  m.logged.set(kind, n);
  return n <= limit;
}
