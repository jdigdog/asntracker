-- Migration 0003: baseline path basis (contracts 1.4.0).
-- Which paths a baseline's as_hash set was built from: 'probe' (hop ASNs as the probe reported
-- them) or 'enriched' (hop ASNs from enrichment). Rows written before enrichment existed are
-- 'probe'. The detector uses this to tell a baseline built before enrichment was switched on.

ALTER TABLE baselines ADD COLUMN path_basis TEXT NOT NULL DEFAULT 'probe' CHECK (path_basis IN ('probe', 'enriched'));
