-- Settled and expired calls leave this index automatically.
CREATE INDEX runs_model_reserved ON runs(started_at)
 WHERE kind='model' AND json_extract(stats,'$.state')='reserved';
