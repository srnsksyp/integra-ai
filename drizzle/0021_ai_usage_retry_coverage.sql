BEGIN;

ALTER TABLE "ai_usage_events"
  ALTER COLUMN "retry_count" DROP NOT NULL,
  ALTER COLUMN "retry_count" DROP DEFAULT;

-- Older events cannot distinguish an unmeasured attempt from a confirmed
-- first attempt, and their retry rows are not deduplicated.
UPDATE "ai_usage_events" SET "retry_count" = NULL;

COMMIT;
