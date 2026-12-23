-- Migration 0005: campaign ASN sightings (contracts 1.9.0).
-- One row per (campaign ASN, prefix) the route poller has seen it on, kept current by every
-- stored poll, so the announcements view reads a small table instead of scanning bgp_state.
-- live_since starts the current run of sightings (reset when a poll sees it again after gone_at).

CREATE TABLE asn_sightings (
  asn             INTEGER NOT NULL,
  prefix          TEXT NOT NULL,
  region_id       TEXT,
  first_seen_at   TEXT NOT NULL,
  live_since      TEXT NOT NULL,
  last_seen_at    TEXT NOT NULL,
  as_origin       INTEGER NOT NULL DEFAULT 0,
  ever_as_origin  INTEGER NOT NULL DEFAULT 0,
  peer_share      REAL,
  gone_at         TEXT,
  PRIMARY KEY (asn, prefix)
);
CREATE INDEX idx_asn_sightings_prefix ON asn_sightings (prefix);

-- Backfill from polls already stored: first and last sighting per pair, origin role and share
-- from the latest poll that saw it, and gone_at from the prefix's latest poll when that poll
-- (later than the last sighting) no longer shows the ASN.
INSERT INTO asn_sightings (asn, prefix, region_id, first_seen_at, live_since, last_seen_at, as_origin, ever_as_origin, peer_share, gone_at)
SELECT p.asn, p.prefix, p.region_id, p.first_seen, p.first_seen, p.last_seen,
       COALESCE((SELECT o.value IS NOT NULL FROM bgp_state s2 LEFT JOIN json_each(s2.origins) o ON CAST(json_extract(o.value, '$.asn') AS INTEGER) = p.asn
         WHERE s2.prefix = p.prefix AND s2.polled_at = p.last_seen LIMIT 1), 0),
       p.ever_origin,
       (SELECT CAST(json_extract(o.value, '$.peerShare') AS REAL) FROM bgp_state s2, json_each(s2.origins) o
         WHERE s2.prefix = p.prefix AND s2.polled_at = p.last_seen AND CAST(json_extract(o.value, '$.asn') AS INTEGER) = p.asn LIMIT 1),
       (SELECT MIN(s3.polled_at) FROM bgp_state s3 WHERE s3.prefix = p.prefix AND s3.polled_at > p.last_seen)
FROM (
  SELECT CAST(j.value AS INTEGER) AS asn, s.prefix AS prefix, MAX(s.region_id) AS region_id,
         MIN(s.polled_at) AS first_seen, MAX(s.polled_at) AS last_seen,
         MAX(EXISTS (SELECT 1 FROM json_each(s.origins) o WHERE CAST(json_extract(o.value, '$.asn') AS INTEGER) = CAST(j.value AS INTEGER))) AS ever_origin
  FROM bgp_state s, json_each(s.campaign_asns_seen) j
  WHERE s.campaign_asn_present = 1
  GROUP BY CAST(j.value AS INTEGER), s.prefix
) p;
