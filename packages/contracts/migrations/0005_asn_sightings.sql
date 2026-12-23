-- Migration 0005: campaign ASN sightings (contracts 1.9.0).
-- One row per (campaign ASN, prefix) the route poller has seen it on, kept current by every
-- stored poll, so the announcements view reads a small table instead of scanning bgp_state.

CREATE TABLE asn_sightings (
  asn             INTEGER NOT NULL,
  prefix          TEXT NOT NULL,
  region_id       TEXT,
  first_seen_at   TEXT NOT NULL,
  last_seen_at    TEXT NOT NULL,
  as_origin       INTEGER NOT NULL DEFAULT 0,
  ever_as_origin  INTEGER NOT NULL DEFAULT 0,
  peer_share      REAL,
  gone_at         TEXT,
  PRIMARY KEY (asn, prefix)
);
CREATE INDEX idx_asn_sightings_prefix ON asn_sightings (prefix);

-- Backfill from polls already stored. Origin fields and goneAt are settled by the next stored
-- poll of each prefix.
INSERT INTO asn_sightings (asn, prefix, region_id, first_seen_at, last_seen_at, as_origin, ever_as_origin)
SELECT CAST(j.value AS INTEGER), s.prefix, MAX(s.region_id), MIN(s.polled_at), MAX(s.polled_at), 0,
       MAX(EXISTS (SELECT 1 FROM json_each(s.origins) o WHERE CAST(json_extract(o.value, '$.asn') AS INTEGER) = CAST(j.value AS INTEGER)))
FROM bgp_state s, json_each(s.campaign_asns_seen) j
WHERE s.campaign_asn_present = 1
GROUP BY CAST(j.value AS INTEGER), s.prefix;
