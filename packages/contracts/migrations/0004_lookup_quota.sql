-- Migration 0004: shared lookup quota (contracts 1.7.0).
-- Fixed-window counters for calls to rate-limited outside APIs, shared by every isolate.
-- One row per (key, window). last_grant holds the units granted by the latest take, so one
-- upsert can both spend and report what it granted.

CREATE TABLE lookup_quota (
  key TEXT NOT NULL,
  window_start TEXT NOT NULL,
  spent INTEGER NOT NULL DEFAULT 0 CHECK (spent >= 0),
  last_grant INTEGER NOT NULL DEFAULT 0 CHECK (last_grant >= 0),
  PRIMARY KEY (key, window_start)
);
