import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestDb } from '@routemon/contracts/testing';
import { describe, expect, it } from 'vitest';
import { createRecordingDb, createRepositories, createSettingsReader, loadSeed, renderSql } from '../src/index';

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
    const rec = createRecordingDb();
    await loadSeed(createRepositories(rec), seed, { now: NOW });
    const sql = renderSql(rec.statements);
    expect(sql).not.toMatch(/\?/);
    expect(rec.statements.every((s) => /ON CONFLICT[^;]*DO NOTHING/.test(s.sql))).toBe(true);
    const db = createTestDb();
    db.exec(sql);
    db.exec(sql);
    expect(count(db, 'regions')).toBe(22);
    expect(count(db, 'sources')).toBe(32);
    expect(count(db, 'targets')).toBe(20);
  });
});
