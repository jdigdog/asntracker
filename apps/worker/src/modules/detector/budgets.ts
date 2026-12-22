import type { Clock, LookupBudget } from '@routemon/contracts';

/**
 * Network lookup budgets for hop enrichment, per 5 minutes across the isolate.
 *
 * The sample.ingested consumer runs one batch at a time (max_concurrency = 1), so one isolate
 * holds every lookup the detector makes; a module-scope window per kind therefore bounds the
 * calls that share the API quota with BGP polling. Windows are aligned to the clock (they start
 * at :00, :05, :10 ...) and refill when the clock moves into the next one, also in the middle
 * of a batch: each budget is one object whose `remaining` is computed on read, so an enricher
 * that holds it always sees the current window.
 *
 * Origin and name lookups have separate windows, so name lookups (annotations) can never spend
 * what origin lookups (path identity) need. The cap of each comes from settings
 * (enrich.lookup.origins_per_5min, enrich.lookup.names_per_5min) and is re-read per batch; a
 * changed cap applies to the current window at once, keeping what it already spent.
 */

export type LookupKind = 'origins' | 'names';

export const LOOKUP_WINDOW_MS = 5 * 60_000;

class WindowBudget implements LookupBudget {
  private windowStart = Number.NEGATIVE_INFINITY;
  private spent = 0;

  constructor(
    private clock: Clock,
    private max: number,
  ) {}

  configure(clock: Clock, max: number) {
    this.clock = clock;
    this.max = max;
  }

  private roll() {
    const start = Math.floor(this.clock.now().getTime() / LOOKUP_WINDOW_MS) * LOOKUP_WINDOW_MS;
    if (start !== this.windowStart) {
      this.windowStart = start;
      this.spent = 0;
    }
  }

  /** Lookups still allowed in the current window. */
  get remaining(): number {
    this.roll();
    return Math.max(0, this.max - this.spent);
  }

  /** A lookup takes one unit with `remaining -= 1`; that is recorded as spent in this window. */
  set remaining(value: number) {
    this.roll();
    this.spent = Math.max(0, this.max - value);
  }

  /** Lookups spent in the current window. */
  spentInWindow(): number {
    this.roll();
    return this.spent;
  }
}

const budgets = new Map<LookupKind, WindowBudget>();

/** The isolate's budget of one kind, capped at `max` lookups per 5-minute window. */
export function lookupBudget(kind: LookupKind, clock: Clock, max: number): LookupBudget & { spentInWindow(): number } {
  let b = budgets.get(kind);
  if (!b) {
    b = new WindowBudget(clock, max);
    budgets.set(kind, b);
  } else {
    b.configure(clock, max);
  }
  return b;
}

/** Forgets every window. Tests only: an isolate never resets. */
export function resetLookupBudgets(): void {
  budgets.clear();
}
