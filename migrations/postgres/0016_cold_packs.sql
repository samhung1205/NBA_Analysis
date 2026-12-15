-- Lossless, compressed audit copies. The codec is compression only, not a
-- security boundary. Never expose payloads via Data API.
CREATE TABLE IF NOT EXISTS cold_packs (
  pack_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_table text NOT NULL CHECK (source_table IN ('cold_decisions','cold_sizing_batches',
      'market_pricing_snapshots','bet_sizing_snapshots')),
  row_count integer NOT NULL CHECK (row_count > 0),
  digest text NOT NULL,
  payload bytea NOT NULL,
  packed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE cold_packs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON cold_packs FROM PUBLIC;
DO $$
DECLARE api_role text;
BEGIN
  FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated')
  LOOP
    EXECUTE format('REVOKE ALL ON %I.cold_packs FROM %I', current_schema(), api_role);
  END LOOP;
END $$;
