-- A catalog discrepancy and visitor reports can request the same review independently.
CREATE TABLE duty_checks (
  offer_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'models' CHECK(kind IN ('models','votes')),
  reason TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  PRIMARY KEY (offer_id,kind)
);
INSERT INTO duty_checks(offer_id,reason,requested_at,fingerprint)
  SELECT offer_id,reason,requested_at,fingerprint FROM free_model_checks;
DROP TABLE free_model_checks;
CREATE INDEX duty_checks_kind ON duty_checks(kind,requested_at,offer_id);
CREATE VIEW pending_duty_checks AS
  SELECT c.* FROM duty_checks c WHERE requested_at<>''
    AND NOT EXISTS (SELECT 1 FROM duty_decisions d
      WHERE d.ref='offer:'||c.offer_id AND d.created_at>=c.requested_at
        AND (c.kind='models' OR d.state IN ('done','asked','waiting')));

CREATE TABLE offer_votes (
  offer_id TEXT NOT NULL REFERENCES offers(id),
  anonymous_id INTEGER NOT NULL REFERENCES anonymous_comment_users(id),
  vote TEXT NOT NULL CHECK(vote IN ('ok','bad')),
  network_hash TEXT NOT NULL,
  cast_at TEXT NOT NULL,
  PRIMARY KEY (offer_id,anonymous_id)
);
CREATE INDEX votes_recent ON offer_votes(cast_at,offer_id);
CREATE INDEX votes_by_offer ON offer_votes(offer_id,cast_at,vote,anonymous_id);
CREATE INDEX votes_bad_networks ON offer_votes(offer_id,cast_at,network_hash) WHERE vote='bad';

-- A retry budget belongs to the queued reports, not a particular revision of the offer.
CREATE VIEW vote_check_queue AS
  SELECT c.offer_id,c.reason,c.requested_at,
    count(d.id) AS parks,max(d.created_at) AS last_park
  FROM pending_duty_checks c LEFT JOIN duty_decisions d
    ON d.ref='offer:'||c.offer_id AND d.state='parked' AND d.created_at>=c.requested_at
  WHERE c.kind='votes' GROUP BY c.offer_id;

-- Freeze the ten oldest eligible reports across pages and decision submissions in one run.
ALTER TABLE duty_runs ADD COLUMN vote_checks_json TEXT CHECK(vote_checks_json IS NULL OR json_valid(vote_checks_json));
