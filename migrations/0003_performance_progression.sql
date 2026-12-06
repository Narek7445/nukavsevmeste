-- nukavsevmeste.org v2
-- Migration: 0003_performance_progression
-- Preserve the legacy passedNextStage value without conflating missing with false.

ALTER TABLE performances
ADD COLUMN passed_next_stage INTEGER
CHECK (passed_next_stage IN (0, 1));

INSERT INTO schema_migrations (version)
VALUES ('0003_performance_progression');
