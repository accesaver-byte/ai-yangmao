CREATE TABLE duty_runs(id TEXT PRIMARY KEY,started_at TEXT NOT NULL,finished_at TEXT,ok INTEGER,stats_json TEXT,note TEXT);
CREATE TABLE duty_decisions(id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES duty_runs(id),ref TEXT NOT NULL,revision TEXT NOT NULL,
 verdict TEXT NOT NULL,offer_id TEXT,line_zh TEXT NOT NULL,detail_json TEXT NOT NULL,task_id TEXT,task_revision INTEGER,decision_id TEXT,
 state TEXT NOT NULL CHECK(state IN ('done','waiting','asked','parked','dropped','undone')),due_at TEXT,
 outcome TEXT CHECK(outcome IN ('right','wrong')),outcome_at TEXT,created_at TEXT NOT NULL,UNIQUE(run_id,ref));
CREATE TABLE offer_passages(offer_id TEXT PRIMARY KEY REFERENCES offers(id),url TEXT NOT NULL,snippets_json TEXT NOT NULL,checked_at TEXT NOT NULL,fails INTEGER NOT NULL DEFAULT 0);
CREATE INDEX duty_due ON duty_decisions(state,due_at);
CREATE INDEX duty_ref ON duty_decisions(ref,created_at);
CREATE INDEX duty_verdict ON duty_decisions(verdict,created_at);

-- A verified replacement page is a watch target only. An evidence edit resets that choice.
CREATE TRIGGER duty_reset_watch AFTER UPDATE OF evidence ON offers
WHEN json_extract(OLD.evidence,'$.url') IS NOT json_extract(NEW.evidence,'$.url')
BEGIN
 DELETE FROM offer_passages WHERE offer_id=NEW.id;
END;
