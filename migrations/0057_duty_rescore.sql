-- Keep the original judgment time for the stage replay.
UPDATE duty_decisions SET outcome = NULL
WHERE outcome = 'wrong' AND state = 'done' AND task_id IS NOT NULL;
