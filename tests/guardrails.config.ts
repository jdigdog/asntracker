/**
 * Paths and patterns for tests/guardrails.test.ts. Lead-owned.
 */

/** Directories scanned for source files. */
export const SCAN_ROOTS = ['apps', 'packages'];

/** Never scanned. */
export const IGNORED_DIRS = ['node_modules', 'dist', '.wrangler', '.tsbuild'];

/** Source file extensions scanned. */
export const SOURCE_EXT = /\.(ts|tsx|mts|js|mjs)$/;

/** Test files: exempt from the literal and SQL rules, still bound by the import rules. */
export const TEST_FILE = /\.test\.(ts|tsx)$/;

/** Fixture data and loaders may name providers and carry real-world values. */
export const FIXTURE_DIRS = ['packages/contracts/fixtures/'];

/** Files allowed to name providers. */
export const PROVIDER_NAME_ALLOWED = ['packages/providers/', ...FIXTURE_DIRS, 'packages/contracts/test/fixtures.test.ts'];

/** Files allowed to contain SQL. */
export const SQL_ALLOWED = ['packages/storage/src/'];

/** Provider names that must not appear outside PROVIDER_NAME_ALLOWED. */
export const PROVIDER_NAME = /globalping|radar|ris[-_ ]?live|workers[-_ ]?ai/i;

/**
 * Settings keys defined by the seed file that contain a provider name. They are data keys, not
 * provider references, so they are removed before scanning.
 */
export const SEED_SETTING_KEYS_WITH_PROVIDER_NAMES = ['budget.globalping.hourly_cap'];

/** SQL statements. Matched case-sensitively, as written in repository code. */
export const SQL = /\b(?:SELECT\s+[\w*(]|INSERT\s+INTO\s|UPDATE\s+[a-z_]+\s+SET\s|DELETE\s+FROM\s|CREATE\s+(?:TABLE|(?:UNIQUE\s+)?INDEX)\s|DROP\s+TABLE\s)/;

/** Generic patterns for real-world network identifiers (documentation ranges are allowed). */
export const GENERIC_LITERALS: { name: string; pattern: RegExp; allow?: RegExp }[] = [
  { name: 'netdiag host domain', pattern: /pure\.cloud/i },
  { name: 'AS-prefixed ASN', pattern: /\bAS\d{3,}\b/ },
  {
    name: 'IPv4 prefix outside documentation ranges',
    pattern: /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\/\d{1,2}\b/g,
    allow: /^(192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/,
  },
];
