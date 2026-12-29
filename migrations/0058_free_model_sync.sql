-- Catalog observations have no intake candidate. Preserve all existing audit rows and indexes.
ALTER TABLE auto_term_updates RENAME TO previous_term_updates;
CREATE TABLE auto_term_updates (
  id TEXT PRIMARY KEY NOT NULL,
  entity_id TEXT NOT NULL REFERENCES benefit_entities(id),
  offer_id TEXT NOT NULL,
  candidate_id TEXT UNIQUE REFERENCES intake_candidates(id),
  base_version_id TEXT NOT NULL,
  kinds_json TEXT NOT NULL CHECK(json_valid(kinds_json)),
  fields_json TEXT NOT NULL CHECK(json_valid(fields_json)),
  previous_json TEXT NOT NULL CHECK(json_valid(previous_json)),
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','applied','skipped','failed','undone')),
  detail TEXT,
  decision_id TEXT,
  owner_actor TEXT,
  owner_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  applied_at TEXT
);
INSERT INTO auto_term_updates SELECT * FROM previous_term_updates;
DROP TABLE previous_term_updates;
CREATE INDEX term_updates_recent ON auto_term_updates(state,applied_at);
CREATE INDEX auto_term_updates_state ON auto_term_updates(state, created_at);
CREATE INDEX auto_term_updates_entity ON auto_term_updates(entity_id, state);

CREATE TABLE free_model_sync (
  provider TEXT PRIMARY KEY NOT NULL,
  revision TEXT NOT NULL,
  last_target TEXT,
  last_count INTEGER NOT NULL,
  pending TEXT,
  first_seen TEXT NOT NULL,
  anomaly_since TEXT,
  anomaly TEXT,
  local_models TEXT,
  blocked TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(blocked))
);
CREATE TABLE free_model_checks (
  offer_id TEXT PRIMARY KEY NOT NULL,
  reason TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  fingerprint TEXT NOT NULL
);
CREATE TABLE free_model_leads (model_key TEXT PRIMARY KEY NOT NULL, url TEXT NOT NULL UNIQUE);

-- Two requests share a server-owned edit receipt. The caller supplies no approval fields.
CREATE TABLE free_model_edits (
  request_id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  task_revision INTEGER NOT NULL,
  business_revision INTEGER NOT NULL,
  offer_updated_at TEXT NOT NULL,
  reviewer TEXT NOT NULL,
  update_json TEXT NOT NULL CHECK(json_valid(update_json))
);
