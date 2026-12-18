/** Object store for raw provider responses. */
export interface RawStore {
  put(key: string, body: string, metadata?: Record<string, string>): Promise<void>;
  get(key: string): Promise<string | null>;
}

/** Raw-store key: <kind>/<yyyy>/<mm>/<dd>/<id>.json, dated in UTC. */
export function rawKey(kind: string, at: string, id: string): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${kind}/${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${id}.json`;
}
