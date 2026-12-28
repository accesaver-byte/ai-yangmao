-- Only sanitized lead fields are retained here. Source configuration stays in sources.
CREATE TABLE duty_scout_reads (
  source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  day TEXT NOT NULL
);
CREATE TABLE duty_scout_queue (
  event TEXT PRIMARY KEY,
  item TEXT NOT NULL
);
CREATE INDEX leads_scout_recent ON leads(created_at) WHERE origin IN ('peer','promo');
