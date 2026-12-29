ALTER TABLE duty_scout_reads ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1;
CREATE TABLE duty_promo_sites (
  host TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  fails INTEGER NOT NULL,
  matched TEXT,
  pending TEXT NOT NULL DEFAULT '[]'
);

-- Help collections are discovery directories, never a grant of official status.
WITH collections(slug) AS (VALUES
  ('3943089-account-login-and-billing'), ('3742473-chatgpt'), ('7835004-chatgpt-business'),
  ('14937394-codex'), ('3675931-api')
)
INSERT OR IGNORE INTO sources(id,platform_id,kind,url,tier)
SELECT 'help-openai-'||slug,'openai','help_index','https://help.openai.com/en/collections/'||slug,'lead'
FROM collections WHERE EXISTS(SELECT 1 FROM platforms WHERE id='openai');
