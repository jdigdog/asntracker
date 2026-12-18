-- Migration 0001: initial schema (contracts 1.0.0).
-- Timestamps are UTC ISO 8601 text. JSON columns hold JSON text. Booleans are 0/1 integers.
-- Repository implementations in packages/storage are the only code that reads or writes these.

CREATE TABLE campaigns (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  published_ranges      TEXT NOT NULL DEFAULT '[]',   -- JSON [{scope, prefix}]
  excluded_source_asns  TEXT NOT NULL DEFAULT '[]',   -- JSON [asn]
  default_probe         TEXT NOT NULL,                -- JSON {type, protocol, port}
  notes                 TEXT NOT NULL DEFAULT '[]',   -- JSON [string]
  created_at            TEXT NOT NULL
);

CREATE TABLE regions (
  id            TEXT PRIMARY KEY,
  campaign_id   TEXT NOT NULL REFERENCES campaigns(id),
  name          TEXT NOT NULL,
  aws_region    TEXT NOT NULL,
  asn           INTEGER NOT NULL,
  window_start  TEXT NOT NULL,
  window_end    TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  UNIQUE (campaign_id, aws_region),
  CHECK (window_end > window_start)
);
CREATE INDEX idx_regions_campaign_window ON regions (campaign_id, window_start);

CREATE TABLE targets (
  id                TEXT PRIMARY KEY,
  campaign_id       TEXT NOT NULL REFERENCES campaigns(id),
  region_id         TEXT NOT NULL REFERENCES regions(id),
  host              TEXT NOT NULL,
  probe_type        TEXT NOT NULL CHECK (probe_type IN ('mtr', 'ping')),
  protocol          TEXT NOT NULL CHECK (protocol IN ('TCP', 'UDP', 'ICMP')),
  port              INTEGER,
  enabled           INTEGER NOT NULL DEFAULT 1,
  state             TEXT NOT NULL DEFAULT 'learning' CHECK (state IN ('learning', 'active', 'retired')),
  label             TEXT,
  notes             TEXT,
  override_reason   TEXT,
  baseline_epoch    INTEGER NOT NULL DEFAULT 0,
  state_changed_at  TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (campaign_id, host, protocol, port)
);
CREATE INDEX idx_targets_region ON targets (region_id);
CREATE INDEX idx_targets_state ON targets (state);

CREATE TABLE sources (
  id            TEXT PRIMARY KEY,
  campaign_id   TEXT NOT NULL REFERENCES campaigns(id),
  metro         TEXT NOT NULL,
  country       TEXT,
  asn           INTEGER,
  network_name  TEXT,
  type          TEXT CHECK (type IS NULL OR type IN ('eyeball', 'datacenter', 'any')),
  fallback_for  TEXT REFERENCES sources(id),
  rank          INTEGER NOT NULL DEFAULT 0,
  region_id     TEXT REFERENCES regions(id),
  enabled       INTEGER NOT NULL DEFAULT 1,
  last_probe    TEXT                                  -- JSON {asn, city, country, network, at}
);
CREATE INDEX idx_sources_campaign ON sources (campaign_id, fallback_for, rank);

CREATE TABLE paths (
  id             INTEGER PRIMARY KEY,
  ip_hash        TEXT NOT NULL,
  as_hash        TEXT,                                -- fixed at insert; a path whose ASNs differ is a new row
  hops           TEXT NOT NULL,                       -- JSON [Hop]
  hop_count      INTEGER NOT NULL,
  first_seen_at  TEXT NOT NULL,
  enriched_at    TEXT
);
CREATE UNIQUE INDEX idx_paths_identity ON paths (ip_hash, COALESCE(as_hash, ''));
CREATE INDEX idx_paths_as_hash ON paths (as_hash);
CREATE INDEX idx_paths_unenriched ON paths (enriched_at) WHERE enriched_at IS NULL;

CREATE TABLE measurements (
  id             TEXT PRIMARY KEY,
  provider_ref   TEXT NOT NULL,
  target_id      TEXT NOT NULL REFERENCES targets(id),
  source_ids     TEXT NOT NULL DEFAULT '[]',          -- JSON [source id]
  mode           TEXT NOT NULL CHECK (mode IN ('baseline', 'window', 'settle', 'adhoc')),
  reason         TEXT NOT NULL CHECK (reason IN ('scheduled', 'adhoc')),
  request_id     TEXT,
  requested_at   TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'fetched', 'failed')),
  attempts       INTEGER NOT NULL DEFAULT 0,
  next_fetch_at  TEXT,
  error          TEXT
);
CREATE INDEX idx_measurements_due ON measurements (status, next_fetch_at);
CREATE INDEX idx_measurements_request ON measurements (request_id) WHERE request_id IS NOT NULL;

CREATE TABLE samples (
  id                INTEGER PRIMARY KEY,
  measurement_id    TEXT NOT NULL,
  source_id         TEXT NOT NULL REFERENCES sources(id),
  target_id         TEXT NOT NULL REFERENCES targets(id),
  region_id         TEXT NOT NULL REFERENCES regions(id),
  mode              TEXT NOT NULL CHECK (mode IN ('baseline', 'window', 'settle', 'adhoc')),
  scheduled_at      TEXT NOT NULL,
  measured_at       TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('ok', 'probe_offline', 'unresolved_target', 'failed')),
  path_id           INTEGER REFERENCES paths(id),
  resolved_address  TEXT,
  reached           INTEGER,
  loss_pct          REAL,
  rtt_avg_ms        REAL,
  rtt_worst_ms      REAL,
  probe_asn         INTEGER,
  probe_city        TEXT,
  probe_country     TEXT,
  probe_network     TEXT,
  raw_key           TEXT,
  UNIQUE (measurement_id, source_id, target_id)
);
CREATE INDEX idx_samples_target_time ON samples (target_id, measured_at);
CREATE INDEX idx_samples_pair_time ON samples (source_id, target_id, measured_at);
CREATE INDEX idx_samples_region_time ON samples (region_id, measured_at);

CREATE TABLE bgp_state (
  id                    INTEGER PRIMARY KEY,
  prefix                TEXT NOT NULL,
  region_id             TEXT REFERENCES regions(id),
  polled_at             TEXT NOT NULL,
  origins               TEXT NOT NULL DEFAULT '[]',   -- JSON [{asn, peerShare}]
  distinct_path_count   INTEGER NOT NULL,
  peer_count            INTEGER NOT NULL,
  collector_count       INTEGER NOT NULL,
  campaign_asn_present  INTEGER NOT NULL,
  campaign_asns_seen    TEXT NOT NULL DEFAULT '[]',   -- JSON [asn]
  raw_key               TEXT
);
CREATE INDEX idx_bgp_state_prefix_time ON bgp_state (prefix, polled_at);
CREATE INDEX idx_bgp_state_region_time ON bgp_state (region_id, polled_at);

CREATE TABLE bgp_updates (
  id            INTEGER PRIMARY KEY,
  message_key   TEXT NOT NULL UNIQUE,
  observed_at   TEXT NOT NULL,
  collector     TEXT NOT NULL,
  peer_asn      INTEGER NOT NULL,
  peer_address  TEXT,
  prefix        TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('announce', 'withdraw')),
  as_path       TEXT NOT NULL DEFAULT '[]',           -- JSON [asn]
  region_id     TEXT REFERENCES regions(id)
);
CREATE INDEX idx_bgp_updates_prefix_time ON bgp_updates (prefix, observed_at);
CREATE INDEX idx_bgp_updates_region_time ON bgp_updates (region_id, observed_at);

CREATE TABLE watched_prefixes (
  campaign_id    TEXT NOT NULL REFERENCES campaigns(id),
  prefix         TEXT NOT NULL,
  parent_range   TEXT NOT NULL,
  region_id      TEXT REFERENCES regions(id),          -- NULL = unassigned
  origin         TEXT NOT NULL CHECK (origin IN ('published', 'discovered')),
  first_seen_at  TEXT NOT NULL,
  last_seen_at   TEXT NOT NULL,
  active         INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (campaign_id, prefix)
);

CREATE TABLE coverage_gaps (
  id          TEXT PRIMARY KEY,
  feed        TEXT NOT NULL CHECK (feed IN ('stream', 'poll')),
  started_at  TEXT NOT NULL,
  ended_at    TEXT,
  reason      TEXT NOT NULL
);
CREATE INDEX idx_coverage_gaps_time ON coverage_gaps (started_at);

CREATE TABLE baselines (
  source_id     TEXT NOT NULL REFERENCES sources(id),
  target_id     TEXT NOT NULL REFERENCES targets(id),
  epoch         INTEGER NOT NULL,
  computed_at   TEXT NOT NULL,
  frozen        INTEGER NOT NULL DEFAULT 0,
  as_hashes     TEXT NOT NULL DEFAULT '[]',           -- JSON [{hash, share}]
  loss_p50      REAL,
  loss_p95      REAL,
  rtt_p50       REAL,
  rtt_p95       REAL,
  sample_count  INTEGER NOT NULL,
  PRIMARY KEY (source_id, target_id, epoch)
);

CREATE TABLE incidents (
  id                TEXT PRIMARY KEY,
  campaign_id       TEXT NOT NULL REFERENCES campaigns(id),
  region_id         TEXT NOT NULL REFERENCES regions(id),
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  opened_at         TEXT NOT NULL,
  closed_at         TEXT,
  anchor_event_id   TEXT,
  summary           TEXT,                              -- JSON IncidentSummary
  narrative         TEXT,
  narrative_status  TEXT NOT NULL DEFAULT 'none' CHECK (narrative_status IN ('none', 'generated', 'template', 'failed')),
  narrative_input   TEXT,                              -- JSON IncidentSummary
  narrative_model   TEXT,
  prompt_version    TEXT
);
CREATE INDEX idx_incidents_region_time ON incidents (region_id, opened_at);
CREATE INDEX idx_incidents_status ON incidents (status, opened_at);

CREATE TABLE events (
  id            TEXT PRIMARY KEY,
  campaign_id   TEXT NOT NULL REFERENCES campaigns(id),
  type          TEXT NOT NULL,
  severity      TEXT NOT NULL CHECK (severity IN ('info', 'low', 'medium', 'high')),
  region_id     TEXT REFERENCES regions(id),
  source_id     TEXT REFERENCES sources(id),
  target_id     TEXT REFERENCES targets(id),
  prefix        TEXT,
  occurred_at   TEXT NOT NULL,
  detected_at   TEXT NOT NULL,
  before_ref    TEXT,                                  -- JSON {kind, id}
  after_ref     TEXT,                                  -- JSON {kind, id}
  detail        TEXT NOT NULL DEFAULT '{}',            -- JSON object
  incident_id   TEXT REFERENCES incidents(id),
  rule_version  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_events_region_time ON events (region_id, occurred_at);
CREATE INDEX idx_events_incident ON events (incident_id);

CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,                           -- JSON value
  updated_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL
);

CREATE TABLE audit_log (
  id           INTEGER PRIMARY KEY,
  at           TEXT NOT NULL,
  user         TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('viewer', 'admin')),
  action       TEXT NOT NULL,
  resource     TEXT NOT NULL,
  resource_id  TEXT,
  before       TEXT,                                   -- JSON
  after        TEXT,                                   -- JSON
  reason       TEXT
);
CREATE INDEX idx_audit_resource_time ON audit_log (resource, at);
CREATE INDEX idx_audit_user_time ON audit_log (user, at);
