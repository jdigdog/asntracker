import type { ModuleContext, Region, Source, Target } from '@routemon/contracts';

/**
 * Per-invocation memo. The runtime builds one ModuleContext per queue batch or cron tick, so
 * configuration rows read here are shared by every message of a batch and dropped after it.
 * Admin edits therefore take effect on the next batch.
 */
interface Memo {
  targets: Map<string, Promise<Target | null>>;
  regions: Map<string, Promise<Region[]>>;
  sources: Map<string, Promise<Source[]>>;
}

const memos = new WeakMap<ModuleContext, Memo>();

function memoOf(ctx: ModuleContext): Memo {
  let m = memos.get(ctx);
  if (!m) {
    m = { targets: new Map(), regions: new Map(), sources: new Map() };
    memos.set(ctx, m);
  }
  return m;
}

function once<K, V>(map: Map<K, Promise<V>>, key: K, load: () => Promise<V>): Promise<V> {
  let p = map.get(key);
  if (!p) {
    p = load();
    p.catch(() => map.delete(key));
    map.set(key, p);
  }
  return p;
}

export const targetOf = (ctx: ModuleContext, id: string) => once(memoOf(ctx).targets, id, () => ctx.repos.targets.get(id));
export const regionsOf = (ctx: ModuleContext, campaignId: string) =>
  once(memoOf(ctx).regions, campaignId, () => ctx.repos.regions.listByCampaign(campaignId));
export const sourcesOf = (ctx: ModuleContext, campaignId: string) =>
  once(memoOf(ctx).sources, campaignId, () => ctx.repos.sources.list(campaignId));
