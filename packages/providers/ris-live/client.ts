import type { BgpStreamProvider, BgpUpdateInput, StreamFilter, StreamHandlers, StreamSubscription } from '@routemon/contracts';
import { parseRisMessage, subscribeMessages, type ParseContext } from './map';

/** The parts of a WebSocket the adapter uses; satisfied by the Workers and browser WebSocket. */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: never) => void): void;
}

export type Connector = (url: string) => Promise<SocketLike>;

export interface TimerApi {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface RisLiveOptions {
  url?: string;
  /** Opens the socket. Defaults to a Workers fetch upgrade. */
  connect?: Connector;
  now?: () => Date;
  timers?: TimerApi;
  /** Keep-alive ping period. */
  pingMs?: number;
  /** A socket silent for this long (no message, no pong) is treated as dropped. */
  idleMs?: number;
  /** Connect timeout. */
  connectTimeoutMs?: number;
  /** Errors thrown by handlers; they never close the stream. */
  onHandlerError?: (error: unknown) => void;
}

/** Generic client name sent as the documented `client` query parameter; no personal details. */
export const CLIENT_NAME = 'routemon';
export const DEFAULT_URL = `wss://ris-live.ripe.net/v1/ws/?client=${CLIENT_NAME}`;
export const DEFAULT_PING_MS = 30_000;
export const DEFAULT_IDLE_MS = 120_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

/** Opens an outbound WebSocket in workerd: fetch with an Upgrade header, then accept(). */
export const workersConnector: Connector = async (url) => {
  const res = await fetch(url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:'), { headers: { Upgrade: 'websocket' } });
  const ws = (res as Response & { webSocket?: (SocketLike & { accept(): void }) | null }).webSocket;
  if (!ws) throw new Error(`stream upgrade refused: HTTP ${res.status}`);
  ws.accept();
  return ws;
};

const defaultTimers: TimerApi = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

function decode(data: unknown): unknown {
  let text: string | null = null;
  if (typeof data === 'string') text = data;
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
  else if (ArrayBuffer.isView(data)) text = new TextDecoder().decode(data as Uint8Array);
  if (text === null) return data;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

const NO_REGION: ParseContext = { regionIdForPrefix: () => null };

/**
 * RIPE RIS Live adapter. One subscribe() opens one socket and sends one subscription per ASN
 * (matched anywhere in the path) and per range (with more-specifics). It does not reconnect:
 * when the socket drops it reports a gap and closes, and the caller decides when to reconnect.
 * Rows from subscribe() carry regionId null; the caller assigns regions.
 */
export class RisLiveProvider implements BgpStreamProvider {
  readonly key = 'ris-live';
  private readonly url: string;
  private readonly connect: Connector;
  private readonly now: () => Date;
  private readonly timers: TimerApi;

  constructor(private readonly options: RisLiveOptions = {}) {
    this.url = options.url ?? DEFAULT_URL;
    this.connect = options.connect ?? workersConnector;
    this.now = options.now ?? (() => new Date());
    this.timers = options.timers ?? defaultTimers;
  }

  parseMessage(raw: unknown, context: ParseContext): BgpUpdateInput[] {
    return parseRisMessage(raw, context);
  }

  async subscribe(filter: StreamFilter, handlers: StreamHandlers): Promise<StreamSubscription> {
    const timeoutMs = this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ws = await Promise.race([
      this.connect(this.url),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`stream connect: no answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));

    const onError = this.options.onHandlerError ?? (() => {});
    const call = (fn: () => void | Promise<void>) => {
      try {
        Promise.resolve(fn()).catch(onError);
      } catch (e) {
        onError(e);
      }
    };

    let closed = false;
    let lastHeard = this.now().getTime();
    const idleMs = this.options.idleMs ?? DEFAULT_IDLE_MS;

    const finish = (reason: string, gap: boolean, startedAt: number = this.now().getTime()) => {
      if (closed) return;
      closed = true;
      this.timers.clearInterval(pinger);
      if (gap) call(() => handlers.onGap({ startedAt: new Date(startedAt).toISOString(), reason }));
      call(() => handlers.onClose(reason));
    };

    ws.addEventListener('message', ((ev: { data: unknown }) => {
      if (closed) return;
      lastHeard = this.now().getTime();
      const msg = decode(ev.data);
      const updates = parseRisMessage(msg, NO_REGION);
      if (updates.length > 0) call(() => handlers.onUpdates(updates));
    }) as (event: never) => void);
    ws.addEventListener('close', ((ev: { code?: number; reason?: string }) => {
      finish(ev?.reason ? ev.reason : `socket closed (code ${ev?.code ?? 'unknown'})`, true);
    }) as (event: never) => void);
    ws.addEventListener('error', ((ev: { message?: string }) => {
      finish(`socket error${ev?.message ? `: ${ev.message}` : ''}`, true);
      try {
        ws.close(1011, 'error');
      } catch {
        // already closed
      }
    }) as (event: never) => void);

    const pinger = this.timers.setInterval(() => {
      if (closed) return;
      if (this.now().getTime() - lastHeard > idleMs) {
        // Nothing has been received since lastHeard, so the gap starts there.
        finish(`no message for ${Math.round(idleMs / 1000)} s`, true, lastHeard);
        try {
          ws.close(1000, 'idle');
        } catch {
          // already closed
        }
        return;
      }
      try {
        ws.send(JSON.stringify({ type: 'ping' }));
      } catch (e) {
        finish(`ping failed: ${String(e)}`, true);
      }
    }, this.options.pingMs ?? DEFAULT_PING_MS);

    for (const m of subscribeMessages(filter)) ws.send(m);

    return {
      close: async () => {
        if (closed) return;
        finish('closed by client', false);
        try {
          ws.close(1000, 'done');
        } catch {
          // already closed
        }
      },
    };
  }
}
