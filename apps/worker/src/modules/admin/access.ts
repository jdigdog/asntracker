import type { ModuleContext, Role, RuntimeConfig } from '@routemon/contracts';
import { HttpError, type RequestSettings } from './http';

/**
 * Cloudflare Access check, done inside the Worker: the workers.dev hostname is not covered by
 * the Access application, so the edge alone is not enough.
 *
 * - The Cf-Access-Jwt-Assertion header must carry an RS256 JWT signed by a key from
 *   https://<team domain>/cdn-cgi/access/certs (cached; fetched with a timeout).
 * - aud must include ACCESS_AUD, iss must be the team domain, exp must be in the future.
 * - The admin role is decided here, from the settings key access.admin_emails (a JSON array of
 *   e-mail addresses). Absent or invalid means nobody is admin.
 * - When access.public_read is true, read routes accept requests without a token (as an
 *   anonymous viewer). Admin routes always need a valid token and the admin role.
 * - Read routes also accept the token from the CF_Authorization cookie when the header is
 *   absent. When the site is public, the Access application covers only the admin paths, so
 *   Access adds the header there alone; a signed-in admin's browser still sends the cookie to
 *   the read routes (/api/me among them), and it is verified exactly like the header. Admin
 *   routes take the header only, so they always pass Access at the edge.
 *
 * The api and admin modules each keep an identical copy of this file; a test fails when they
 * drift. Contract request: hoist it into contracts (or verify once in the runtime).
 */

/** Settings keys not yet in the contract settings schema (see contract requests). */
export const ADMIN_EMAILS_KEY = 'access.admin_emails';
export const PUBLIC_READ_KEY = 'access.public_read';

export const ACCESS_HEADER = 'cf-access-jwt-assertion';
export const ACCESS_COOKIE = 'CF_Authorization';
export const ANONYMOUS_USER = 'anonymous';

export interface Identity {
  user: string;
  role: Role;
  /** False for anonymous readers when read routes are public. */
  authenticated: boolean;
}

export interface Jwk {
  kid?: string;
  kty: string;
  alg?: string;
  n?: string;
  e?: string;
  use?: string;
}

export type JwksFetcher = (url: string, timeoutMs: number) => Promise<{ keys: Jwk[] }>;

export interface AccessClaims {
  email: string | null;
  commonName: string | null;
  sub: string | null;
}

export interface AccessVerifier {
  verify(token: string, config: RuntimeConfig, nowMs: number): Promise<AccessClaims>;
}

export interface VerifierOptions {
  /** Defaults to fetch with an abort timeout. Tests pass local keys and never fetch. */
  fetchJwks?: JwksFetcher;
  /** How long fetched keys are trusted before a refresh. */
  cacheTtlMs?: number;
  /** Minimum time between refreshes triggered by an unknown kid. */
  minRefreshMs?: number;
  timeoutMs?: number;
  /** Allowed clock skew for exp and nbf. */
  leewaySeconds?: number;
}

class TokenError extends Error {}

const defaultFetchJwks: JwksFetcher = async (url, timeoutMs) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`certs endpoint answered ${res.status}`);
  const body = (await res.json()) as { keys?: unknown };
  if (!Array.isArray(body.keys)) throw new Error('certs endpoint returned no keys');
  return { keys: body.keys as Jwk[] };
};

/** The team domain without scheme or trailing slash. */
export const teamHost = (domain: string) => domain.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');

function b64urlBytes(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new TokenError('malformed token');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlJson(s: string): Record<string, unknown> {
  const v = JSON.parse(new TextDecoder().decode(b64urlBytes(s))) as unknown;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new TokenError('malformed token');
  return v as Record<string, unknown>;
}

interface KeySet {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

export function createAccessVerifier(options: VerifierOptions = {}): AccessVerifier {
  const fetchJwks = options.fetchJwks ?? defaultFetchJwks;
  const ttl = options.cacheTtlMs ?? 10 * 60_000;
  const minRefresh = options.minRefreshMs ?? 30_000;
  const timeoutMs = options.timeoutMs ?? 3_000;
  const leeway = options.leewaySeconds ?? 30;
  const sets = new Map<string, KeySet>();
  const inflight = new Map<string, Promise<KeySet>>();

  async function load(url: string, nowMs: number): Promise<KeySet> {
    let p = inflight.get(url);
    if (!p) {
      p = (async () => {
        const { keys } = await fetchJwks(url, timeoutMs);
        const map = new Map<string, CryptoKey>();
        for (const k of keys) {
          if (k.kty !== 'RSA' || !k.kid || !k.n || !k.e) continue;
          const key = await crypto.subtle.importKey(
            'jwk',
            { kty: 'RSA', n: k.n, e: k.e, alg: 'RS256', ext: true },
            { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
            false,
            ['verify'],
          );
          map.set(k.kid, key);
        }
        const set = { keys: map, fetchedAt: nowMs };
        sets.set(url, set);
        return set;
      })().finally(() => inflight.delete(url));
      inflight.set(url, p);
    }
    return p;
  }

  async function keyFor(url: string, kid: string, nowMs: number): Promise<CryptoKey> {
    let set = sets.get(url);
    if (!set || nowMs - set.fetchedAt > ttl) set = await load(url, nowMs);
    let key = set.keys.get(kid);
    if (!key && nowMs - set.fetchedAt > minRefresh) {
      set = await load(url, nowMs);
      key = set.keys.get(kid);
    }
    if (!key) throw new TokenError('unknown signing key');
    return key;
  }

  return {
    async verify(token, config, nowMs) {
      const host = teamHost(config.accessTeamDomain);
      if (!host || !config.accessAud) throw new TokenError('access is not configured');
      const parts = token.split('.');
      if (parts.length !== 3) throw new TokenError('malformed token');
      const [h, p, s] = parts as [string, string, string];
      const header = b64urlJson(h);
      if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new TokenError('unsupported token');
      const key = await keyFor(`https://${host}/cdn-cgi/access/certs`, header.kid, nowMs);
      const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(s), new TextEncoder().encode(`${h}.${p}`));
      if (!ok) throw new TokenError('bad signature');
      const claims = b64urlJson(p);
      const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!aud.includes(config.accessAud)) throw new TokenError('wrong audience');
      if (claims.iss !== `https://${host}`) throw new TokenError('wrong issuer');
      const now = nowMs / 1000;
      if (typeof claims.exp !== 'number' || claims.exp + leeway <= now) throw new TokenError('expired');
      if (typeof claims.nbf === 'number' && claims.nbf - leeway > now) throw new TokenError('not yet valid');
      const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);
      const out = { email: str(claims.email), commonName: str(claims.common_name), sub: str(claims.sub) };
      if (!out.email && !out.commonName) throw new TokenError('token names no user');
      return out;
    },
  };
}

/** The value of the CF_Authorization cookie, or null. */
export function accessCookie(request: Request): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === ACCESS_COOKIE) {
      const v = part.slice(eq + 1).trim();
      return v === '' ? null : v;
    }
  }
  return null;
}

/** Admin e-mail addresses from settings, lower-cased. Invalid values mean no admins. */
export function adminEmails(settings: RequestSettings): Set<string> {
  const v = settings.raw(ADMIN_EMAILS_KEY);
  if (!Array.isArray(v)) return new Set();
  return new Set(v.filter((x): x is string => typeof x === 'string').map((x) => x.trim().toLowerCase()));
}

export const publicRead = (settings: RequestSettings) => settings.raw(PUBLIC_READ_KEY) === true;

export type Need = 'read' | 'admin';

/**
 * Resolves the caller. Throws 401 without a valid token (unless reads are public and need is
 * read), and 403 when admin is needed and the caller is not an admin.
 */
export async function authorize(
  request: Request,
  ctx: ModuleContext,
  settings: RequestSettings,
  verifier: AccessVerifier,
  need: Need,
): Promise<Identity> {
  const token = request.headers.get(ACCESS_HEADER) ?? (need === 'read' ? accessCookie(request) : null);
  const open = need === 'read' && publicRead(settings);
  const anonymous: Identity = { user: ANONYMOUS_USER, role: 'viewer', authenticated: false };
  if (!token) {
    if (open) return anonymous;
    throw new HttpError(401, 'unauthenticated', 'missing or invalid Access token');
  }
  let claims: AccessClaims;
  try {
    claims = await verifier.verify(token, ctx.config, ctx.clock.now().getTime());
  } catch (e) {
    if (!(e instanceof TokenError)) ctx.log.error('access: key fetch failed', { error: String(e) });
    else ctx.log.info('access: token refused', { reason: e.message });
    if (open) return anonymous;
    throw new HttpError(401, 'unauthenticated', 'missing or invalid Access token');
  }
  const user = claims.email ?? claims.commonName!;
  const role: Role = claims.email && adminEmails(settings).has(claims.email.toLowerCase()) ? 'admin' : 'viewer';
  if (need === 'admin' && role !== 'admin') throw new HttpError(403, 'forbidden', 'admin role required');
  return { user, role, authenticated: true };
}
