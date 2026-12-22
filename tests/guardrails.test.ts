import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FIXTURE_DIRS,
  GENERIC_LITERALS,
  IGNORED_DIRS,
  PROVIDER_NAME,
  PROVIDER_NAME_ALLOWED,
  SCAN_ROOTS,
  SEED_SETTING_KEYS_WITH_PROVIDER_NAMES,
  SOURCE_EXT,
  SQL,
  SQL_ALLOWED,
  TEST_FILE,
} from './guardrails.config';

/*
 * Enforces the modularity checks from CLAUDE.md on every source file:
 *  - no hard-coded region, ASN, hostname or prefix (values taken from the seed file)
 *  - no provider name outside packages/providers
 *  - no module importing another module's files; modules depend on contracts only
 *  - no SQL outside repository implementations
 */

const ROOT = resolve(import.meta.dirname, '..');
const rel = (p: string) => relative(ROOT, p).split(sep).join('/');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (IGNORED_DIRS.includes(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (SOURCE_EXT.test(name)) out.push(p);
  }
  return out;
}

const files = SCAN_ROOTS.flatMap((r) => walk(join(ROOT, r))).map((p) => ({ path: rel(p), text: readFileSync(p, 'utf8') }));
const isTest = (p: string) => TEST_FILE.test(p);
const inAny = (p: string, prefixes: string[]) => prefixes.some((x) => p.startsWith(x));

/* ---------- seed-derived literals ---------- */

interface SeedShape {
  campaign: { id: string; excluded_source_asns: number[]; published_ranges: { prefix: string }[] };
  regions: { name: string; aws_region: string; asn: number; target: string | null; source_metro: string[] }[];
}
const seed = JSON.parse(readFileSync(join(ROOT, 'seed/campaign-1.json'), 'utf8')) as SeedShape;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function seedLiterals(s: SeedShape): { label: string; pattern: RegExp }[] {
  const words = new Set<string>();
  const out: { label: string; pattern: RegExp }[] = [];
  const add = (label: string, value: string) => {
    if (words.has(value)) return;
    words.add(value);
    out.push({ label: `${label} "${value}"`, pattern: new RegExp(`(?<![\\w.-])${escape(value)}(?![\\w-])`) });
  };
  add('campaign id', s.campaign.id);
  for (const a of s.campaign.excluded_source_asns) add('ASN', String(a));
  for (const r of s.campaign.published_ranges) {
    add('prefix', r.prefix);
    add('prefix network', r.prefix.split('/')[0]!);
  }
  for (const r of s.regions) {
    add('region name', r.name);
    add('cloud region', r.aws_region);
    add('ASN', String(r.asn));
    if (r.target) add('hostname', r.target);
    for (const m of r.source_metro) add('metro', m);
  }
  return out;
}

export function literalViolations(text: string, patterns = seedLiterals(seed), path = ''): string[] {
  const found: string[] = [];
  for (const { label, pattern } of patterns) if (pattern.test(text)) found.push(label);
  for (const g of GENERIC_LITERALS) {
    const re = new RegExp(g.pattern.source, g.pattern.flags.includes('g') ? g.pattern.flags : g.pattern.flags + 'g');
    const fileAllow = g.allowInFiles && g.allowInFiles.paths.includes(path) ? g.allowInFiles.allow : null;
    for (const m of text.matchAll(re)) {
      if (g.allow?.test(m[0]) || fileAllow?.test(m[0])) continue;
      found.push(`${g.name} "${m[0]}"`);
    }
  }
  return found;
}

/* ---------- imports ---------- */

const IMPORT = /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g;
const importsOf = (text: string) => [...text.matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? m[3]!);

const MODULE_DIR = /^apps\/worker\/src\/modules\/([^/]+)\//;
const PROVIDER_DIR = /^packages\/providers\/([^/]+)\//;

export function importViolations(path: string, text: string): string[] {
  const out: string[] = [];
  const mod = MODULE_DIR.exec(path);
  const prov = PROVIDER_DIR.exec(path);
  for (const spec of importsOf(text)) {
    if (spec.startsWith('.')) {
      const target = rel(resolve(ROOT, dirname(path), spec)) + '/';
      if (mod && !target.startsWith(`apps/worker/src/modules/${mod[1]}/`)) out.push(`${spec} leaves module ${mod[1]}`);
      if (prov && !target.startsWith(`packages/providers/${prov[1]}/`)) out.push(`${spec} leaves provider ${prov[1]}`);
      continue;
    }
    if (mod) {
      const allowed = isTest(path)
        ? ['@routemon/contracts', '@routemon/contracts/testing', '@routemon/contracts/fixtures', '@routemon/storage']
        : ['@routemon/contracts'];
      if (spec.startsWith('@routemon/') && !allowed.includes(spec)) out.push(`${spec} is not allowed in module ${mod[1]}`);
    }
    if (prov && spec.startsWith('@routemon/') && !spec.startsWith('@routemon/contracts')) out.push(`${spec} is not allowed in provider ${prov[1]}`);
    if (!isTest(path) && spec.startsWith('@routemon/contracts/testing') && !path.startsWith('packages/contracts/')) {
      out.push(`${spec} is test-only`);
    }
  }
  return out;
}

/* ---------- tests ---------- */

describe('guardrails', () => {
  it('scans a meaningful set of files', () => {
    expect(files.length).toBeGreaterThan(40);
    expect(files.some((f) => f.path === 'apps/worker/src/index.ts')).toBe(true);
  });

  it('no hard-coded region, ASN, hostname or prefix in code', () => {
    const bad = files
      .filter((f) => !isTest(f.path) && !inAny(f.path, FIXTURE_DIRS))
      .flatMap((f) => literalViolations(f.text, undefined, f.path).map((v) => `${f.path}: ${v}`));
    expect(bad).toEqual([]);
  });

  it('no provider name outside packages/providers and fixtures', () => {
    const bad = files
      .filter((f) => !inAny(f.path, PROVIDER_NAME_ALLOWED))
      .filter((f) => PROVIDER_NAME.test(SEED_SETTING_KEYS_WITH_PROVIDER_NAMES.reduce((t, k) => t.split(k).join(''), f.text)))
      .map((f) => f.path);
    expect(bad).toEqual([]);
  });

  it('no module imports another module, storage or providers', () => {
    const bad = files.flatMap((f) => importViolations(f.path, f.text).map((v) => `${f.path}: ${v}`));
    expect(bad).toEqual([]);
  });

  it('no SQL outside repository implementations', () => {
    const bad = files.filter((f) => !isTest(f.path) && !inAny(f.path, SQL_ALLOWED) && SQL.test(f.text)).map((f) => f.path);
    expect(bad).toEqual([]);
  });

  it('every module folder exists and registers', () => {
    const index = files.find((f) => f.path === 'apps/worker/src/index.ts')!.text;
    for (const m of ['collector', 'bgp', 'detector', 'api', 'admin', 'ai']) {
      expect(files.some((f) => f.path === `apps/worker/src/modules/${m}/index.ts`), m).toBe(true);
      expect(index).toContain(`./modules/${m}/index`);
    }
  });
});

describe('guardrail detectors catch planted violations', () => {
  it('flags seed values and real-world identifiers', () => {
    const planted = [
      `const host = '${seed.regions[0]!.target}';`,
      `const asn = ${seed.regions[0]!.asn};`,
      `if (region === '${seed.regions[0]!.name}') {}`,
      `const p = '${seed.campaign.published_ranges[0]!.prefix}';`,
      `// AS16509 upstream`,
      `const r = '${seed.regions[0]!.aws_region}';`,
    ];
    for (const line of planted) expect(literalViolations(line), line).not.toEqual([]);
    expect(literalViolations(`const doc = '192.0.2.0/24'; const asn = 64500;`)).toEqual([]);
    // Special-use ranges are allowed only in the contracts file that lists them.
    expect(literalViolations(`const r = '10.0.0.0/8';`)).not.toEqual([]);
    expect(literalViolations(`const r = '10.0.0.0/8';`, undefined, 'packages/contracts/src/net.ts')).toEqual([]);
  });

  it('flags provider names, SQL and cross-module imports', () => {
    expect(PROVIDER_NAME.test('new RadarClient()')).toBe(true);
    expect(PROVIDER_NAME.test('const provider = createProviders(env)')).toBe(false);
    expect(PROVIDER_NAME.test('import x from "./radar"')).toBe(true);
    expect(PROVIDER_NAME.test('const p = "ris-live"')).toBe(true);
    expect(SQL.test('db.prepare("SELECT * FROM samples")')).toBe(true);
    expect(SQL.test('// select the best probe')).toBe(false);
    expect(importViolations('apps/worker/src/modules/api/x.ts', `import { a } from '../detector/rules';`)).not.toEqual([]);
    expect(importViolations('apps/worker/src/modules/api/x.ts', `import { createRepositories } from '@routemon/storage';`)).not.toEqual([]);
    expect(importViolations('apps/worker/src/modules/api/x.test.ts', `import { createRepositories } from '@routemon/storage';`)).toEqual([]);
    expect(importViolations('apps/worker/src/modules/api/x.ts', `import { a } from './routes/list';`)).toEqual([]);
    expect(importViolations('packages/providers/radar/x.ts', `import { a } from '../ris-live/parse';`)).not.toEqual([]);
  });
});
