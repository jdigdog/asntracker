import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestDb } from '@routemon/contracts/testing';
import { describe, expect, it } from 'vitest';
import { createRecordingDb, createRepositories, createSettingsReader, loadSeed, renderSeedSql } from '../src/index';

const seed = JSON.parse(readFileSync(join(import.meta.dirname, '../../../seed/campaign-1.json'), 'utf8'));
const NOW = '2026-12-18T00:00:00Z';

function count(db: ReturnType<typeof createTestDb>, table: string): number {
  return (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

describe('loadSeed', () => {
  it('loads campaign one with its regions, targets, sources and settings', async () => {
    const db = createTestDb();
    const repos = createRepositories(db);
    const report = await loadSeed(repos, seed, { now: NOW });
    expect(report.campaign.created).toBe(true);
    expect(report.regions).toEqual({ created: 22, existing: 0 });
    expect(report.targets).toEqual({ created: 20, existing: 0 });
    expect(report.sources).toEqual({ created: 32, existing: 0 });
    expect(count(db, 'settings')).toBe(report.settings.created);
    const settings = await createSettingsReader(repos.settings).all();
    expect(settings['cadence.window.mtr_minutes']).toBe(2);
    expect(settings['detect.active_rules']).toContain('AS_PATH_SHIFT');
  });

  it('is idempotent and never overwrites admin edits in fill mode', async () => {
    const db = createTestDb();
    const repos = createRepositories(db);
    await loadSeed(repos, seed, { now: NOW });
    const [target] = (await repos.targets.list({ campaignId: seed.campaign.id }, { limit: 1 })).items;
    await repos.targets.update(target!.id, { notes: 'edited by admin', port: 5061 });
    await repos.settings.set('detect.loss.p95_plus_points', 5, 'admin@example.net', NOW);

    const again = await loadSeed(repos, seed, { now: '2026-12-19T00:00:00Z' });
    expect(again.campaign.created).toBe(false);
    for (const k of ['regions', 'targets', 'sources', 'settings'] as const) expect(again[k].created).toBe(0);
    expect((await repos.targets.get(target!.id))!.notes).toBe('edited by admin');
    expect((await repos.settings.get('detect.loss.p95_plus_points'))!.value).toBe(5);
    expect(count(db, 'targets')).toBe(20);
  });

  it('force mode updates campaign and region rows only', async () => {
    const db = createTestDb();
    const repos = createRepositories(db);
    await loadSeed(repos, seed, { now: NOW });
    const changed = structuredClone(seed);
    changed.regions[0].window_start = '2027-01-09T16:30:00Z';
    await loadSeed(repos, changed, { now: NOW, mode: 'force' });
    const regions = await repos.regions.listByCampaign(seed.campaign.id);
    expect(regions.find((r) => r.awsRegion === seed.regions[0].aws_region)!.windowStart).toBe('2027-01-09T16:30:00Z');
    expect((await repos.campaigns.get(seed.campaign.id))!.createdAt).toBe(NOW);
  });

  it('renders a fill-only SQL file that loads into a fresh database and is safe to re-apply', async () => {
    const sql = await seedSql();
    expect(sql).not.toMatch(/\?/);
    const db = createTestDb();
    db.exec(sql);
    db.exec(sql);
    expect(count(db, 'regions')).toBe(22);
    expect(count(db, 'sources')).toBe(32);
    expect(count(db, 'targets')).toBe(20);
    expect(count(db, 'seed_runs')).toBe(1);
  });

  it('keeps string values intact when rendering SQL', async () => {
    const odd = structuredClone(seed);
    odd.campaign.name = "Two  spaces\nand a quote's";
    const db = createTestDb();
    db.exec(await seedSql(odd));
    expect((await createRepositories(db).campaigns.get(seed.campaign.id))!.name).toBe(odd.campaign.name);
  });
});

/* A target and a source an admin deleted must not come back on the next seed or deploy. */
describe('seed marker: deleted rows stay deleted', () => {
  async function deleteOneTargetAndSource(db: ReturnType<typeof createTestDb>) {
    const repos = createRepositories(db);
    const target = (await repos.targets.list({ campaignId: seed.campaign.id }, { limit: 1 })).items[0]!;
    expect(await repos.targets.delete(target.id)).toBe(true);
    const source = (await repos.sources.list(seed.campaign.id)).find((s) => s.fallbackFor !== null)!;
    db.sqlite.prepare('DELETE FROM sources WHERE id = ?').run(source.id);
    return { targetId: target.id, sourceId: source.id };
  }

  it('loadSeed in fill and force mode does not re-insert them', async () => {
    const db = createTestDb();
    const repos = createRepositories(db);
    const first = await loadSeed(repos, seed, { now: NOW });
    expect(first.childRows).toBe('seeded');
    const { targetId, sourceId } = await deleteOneTargetAndSource(db);

    const again = await loadSeed(repos, seed, { now: '2026-12-19T00:00:00Z' });
    expect(again.childRows).toBe('skipped');
    await loadSeed(repos, seed, { now: '2026-12-20T00:00:00Z', mode: 'force' });
    expect(await repos.targets.get(targetId)).toBeNull();
    expect(await repos.sources.get(sourceId)).toBeNull();
    expect(count(db, 'targets')).toBe(19);
    expect(count(db, 'sources')).toBe(31);
    expect((await repos.seedRuns.get(seed.campaign.id))!.appliedAt).toBe(NOW);
  });

  it('the rendered seed SQL does not re-insert them', async () => {
    const db = createTestDb();
    const sql = await seedSql();
    db.exec(sql);
    const { targetId, sourceId } = await deleteOneTargetAndSource(db);
    db.exec(sql);
    const repos = createRepositories(db);
    expect(await repos.targets.get(targetId)).toBeNull();
    expect(await repos.sources.get(sourceId)).toBeNull();
    expect(count(db, 'targets')).toBe(19);
    expect(count(db, 'sources')).toBe(31);
  });

  it('SQL and loadSeed share the marker in both directions', async () => {
    const viaSql = createTestDb();
    viaSql.exec(await seedSql());
    const { targetId } = await deleteOneTargetAndSource(viaSql);
    expect((await loadSeed(createRepositories(viaSql), seed, { now: NOW })).childRows).toBe('skipped');
    expect(await createRepositories(viaSql).targets.get(targetId)).toBeNull();

    const viaLoader = createTestDb();
    await loadSeed(createRepositories(viaLoader), seed, { now: NOW });
    const gone = await deleteOneTargetAndSource(viaLoader);
    viaLoader.exec(await seedSql());
    expect(await createRepositories(viaLoader).targets.get(gone.targetId)).toBeNull();
  });

  it('still fills settings keys that are missing on later runs', async () => {
    const db = createTestDb();
    db.exec(await seedSql());
    db.sqlite.prepare(`DELETE FROM settings WHERE key = 'api.max_range_hours'`).run();
    db.exec(await seedSql());
    expect(await createRepositories(db).settings.get('api.max_range_hours')).not.toBeNull();
  });

  it('an interrupted first run (no marker yet) completes on the next run', async () => {
    const db = createTestDb();
    const repos = createRepositories(db);
    await loadSeed(repos, seed, { now: NOW });
    db.sqlite.prepare('DELETE FROM seed_runs').run();
    db.sqlite.prepare('DELETE FROM targets').run();
    const rerun = await loadSeed(repos, seed, { now: NOW });
    expect(rerun.childRows).toBe('seeded');
    expect(count(db, 'targets')).toBe(20);
  });
});

async function seedSql(file: unknown = seed): Promise<string> {
  const rec = createRecordingDb();
  await loadSeed(createRepositories(rec), file, { now: NOW });
  return renderSeedSql(rec.statements, (file as typeof seed).campaign.id);
}
