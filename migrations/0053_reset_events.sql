CREATE TABLE reset_events (
 product TEXT NOT NULL, event_id TEXT NOT NULL, kind TEXT NOT NULL, title_zh TEXT NOT NULL,
 announced_at TEXT NOT NULL, use_before TEXT, scope TEXT, official_url TEXT, terms_url TEXT,
 lane TEXT NOT NULL, reason TEXT, offer_id TEXT, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
 announced_notice_at TEXT, expiry_notice_at TEXT, notified_deadline TEXT, notice_revision INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(product,event_id)
);
CREATE INDEX reset_announced ON reset_events(announced_at) WHERE announced_notice_at IS NULL;
CREATE INDEX reset_deadlines ON reset_events(use_before) WHERE announced_notice_at IS NOT NULL;
CREATE INDEX reset_removed_deadline ON reset_events(notified_deadline) WHERE announced_notice_at IS NOT NULL AND use_before IS NULL AND notified_deadline IS NOT NULL;
CREATE INDEX reset_failed ON reset_events(lane,product,last_seen_at,announced_at);
CREATE INDEX reset_offer ON reset_events(offer_id);
CREATE TABLE notice_incidents (
 key TEXT PRIMARY KEY, since TEXT NOT NULL, text_zh TEXT NOT NULL, sent_at TEXT NOT NULL,
 active INTEGER NOT NULL, revision INTEGER NOT NULL
);
CREATE TABLE reset_heartbeats(product TEXT PRIMARY KEY, ok_at TEXT, last_error TEXT);
CREATE TABLE reset_monitor_start(product TEXT PRIMARY KEY, checked_at TEXT NOT NULL);
CREATE INDEX reset_live_unannounced ON reset_events(use_before) WHERE announced_notice_at IS NULL;
CREATE INDEX digest_confirmation ON deliveries(channel,kind,status,updated_at);
CREATE INDEX screening_recent ON screening_decisions(created_at);
CREATE INDEX tasks_recent ON review_tasks(created_at);
CREATE INDEX decisions_policy_recent ON review_decisions(created_at) WHERE actor GLOB 'policy:*';
CREATE INDEX term_updates_recent ON auto_term_updates(state,applied_at);
CREATE INDEX runs_success ON runs(kind,ok,finished_at);
CREATE INDEX runs_recent ON runs(started_at);
CREATE INDEX offers_deadline ON offers(review_state,claim_end);
CREATE INDEX offers_official_status ON offers(json_extract(official_review,'$.status'));
CREATE INDEX deliveries_recent ON deliveries(channel,created_at);
CREATE INDEX deliveries_status ON deliveries(status,created_at);
-- Avoid decoding all historical delivery payloads for every review preview.
CREATE TABLE review_notice_keys (key TEXT PRIMARY KEY);
INSERT OR IGNORE INTO review_notice_keys
 SELECT json_extract(a.value,'$.key') FROM deliveries d,json_each(d.payload,'$.reviewAlerts') a
 WHERE d.channel='telegram' AND d.status='sent';
CREATE TRIGGER review_notice_sent AFTER UPDATE OF status ON deliveries
WHEN NEW.channel='telegram' AND NEW.status='sent'
BEGIN
 INSERT OR IGNORE INTO review_notice_keys SELECT json_extract(value,'$.key') FROM json_each(NEW.payload,'$.reviewAlerts');
END;
CREATE INDEX leads_notice_status ON leads(status,created_at);
CREATE INDEX proposal_notice_end ON offer_proposals(json_extract(candidate,'$.claimEnd'));
CREATE INDEX sources_health_streak ON sources(enabled,fail_streak);
CREATE INDEX sources_health_success ON sources(enabled,last_ok_at);
CREATE INDEX sources_health_created ON sources(enabled,created_at) WHERE last_ok_at IS NULL;
CREATE INDEX merged_notice_entities ON benefit_entities(state,merged_into);
CREATE INDEX pending_review_events ON identity_events(kind,status,created_at);
-- Merged identities must still find historical sent and uncertain deliveries without scanning every payload.
CREATE INDEX notice_task_entity ON review_tasks(entity_id,id);
CREATE TABLE notice_delivery_refs (
 kind TEXT NOT NULL, ref TEXT NOT NULL, delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
 PRIMARY KEY(kind,ref,delivery_id)
);
CREATE INDEX notice_refs_delivery ON notice_delivery_refs(delivery_id);
INSERT INTO notice_delivery_refs
 SELECT 'offer',i.value,d.id FROM deliveries d,json_tree(d.payload,'$.items') i WHERE i.key='id' AND i.type='text'
 UNION SELECT 'offer',m.value->>'offerId',d.id FROM deliveries d,json_each(d.payload,'$.marks') m WHERE m.value->>'offerId' IS NOT NULL
 UNION SELECT 'task',a.value->>'taskId',d.id FROM deliveries d,json_each(d.payload,'$.reviewAlerts') a WHERE a.value->>'taskId' IS NOT NULL;
CREATE TRIGGER notice_delivery_refs_insert AFTER INSERT ON deliveries
BEGIN
 INSERT INTO notice_delivery_refs
 SELECT 'offer',i.value,NEW.id FROM json_tree(NEW.payload,'$.items') i WHERE i.key='id' AND i.type='text'
 UNION SELECT 'offer',m.value->>'offerId',NEW.id FROM json_each(NEW.payload,'$.marks') m WHERE m.value->>'offerId' IS NOT NULL
 UNION SELECT 'task',a.value->>'taskId',NEW.id FROM json_each(NEW.payload,'$.reviewAlerts') a WHERE a.value->>'taskId' IS NOT NULL;
END;
