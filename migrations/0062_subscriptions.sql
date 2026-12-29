CREATE TABLE subscriptions (
 id TEXT PRIMARY KEY,
 token_hash TEXT NOT NULL UNIQUE,
 webhook_hash TEXT NOT NULL UNIQUE,
 encrypted TEXT NOT NULL,
 provider TEXT NOT NULL,
 suffix TEXT NOT NULL,
 vendors TEXT NOT NULL,
 topics TEXT NOT NULL,
 paused INTEGER NOT NULL DEFAULT 0,
 failures INTEGER NOT NULL DEFAULT 0,
 cursor INTEGER NOT NULL,
 next_at INTEGER NOT NULL,
 revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX subscriptions_queue ON subscriptions(paused,next_at,id);
-- Short-lived reservation prevents concurrent tests for one destination.
CREATE TABLE subscription_claims (
 webhook_hash TEXT PRIMARY KEY,
 expires INTEGER NOT NULL
);
