-- Migration 0002: seed marker (contracts 1.1.0).
-- One row per campaign once its seed has been applied. While the row exists the seed loader
-- (and the rendered seed SQL) never inserts regions, sources or targets for that campaign
-- again, so rows an admin deleted stay deleted.

CREATE TABLE seed_runs (
  campaign_id  TEXT PRIMARY KEY REFERENCES campaigns(id),
  applied_at   TEXT NOT NULL,
  mode         TEXT NOT NULL CHECK (mode IN ('fill', 'force'))
);
