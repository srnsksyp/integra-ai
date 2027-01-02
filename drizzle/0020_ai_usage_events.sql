CREATE TYPE "public"."ai_usage_pipeline" AS ENUM (
  'summary',
  'tasks',
  'risks',
  'ask_ai',
  'chapters'
);

CREATE TYPE "public"."ai_usage_status" AS ENUM (
  'succeeded',
  'failed'
);

CREATE TABLE "ai_usage_events" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "meeting_id" text REFERENCES "meetings"("id") ON DELETE SET NULL,
  "pipeline" "ai_usage_pipeline" NOT NULL,
  "model" text NOT NULL,
  "prompt_tokens" integer,
  "completion_tokens" integer,
  "total_tokens" integer,
  "latency_ms" integer NOT NULL,
  "retry_count" integer NOT NULL DEFAULT 0,
  "estimated_cost_usd_micros" bigint,
  "status" "ai_usage_status" NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "ai_usage_events_prompt_tokens_non_negative"
    CHECK ("prompt_tokens" IS NULL OR "prompt_tokens" >= 0),
  CONSTRAINT "ai_usage_events_completion_tokens_non_negative"
    CHECK ("completion_tokens" IS NULL OR "completion_tokens" >= 0),
  CONSTRAINT "ai_usage_events_total_tokens_non_negative"
    CHECK ("total_tokens" IS NULL OR "total_tokens" >= 0),
  CONSTRAINT "ai_usage_events_latency_non_negative"
    CHECK ("latency_ms" >= 0),
  CONSTRAINT "ai_usage_events_retry_count_non_negative"
    CHECK ("retry_count" >= 0),
  CONSTRAINT "ai_usage_events_cost_non_negative"
    CHECK ("estimated_cost_usd_micros" IS NULL OR "estimated_cost_usd_micros" >= 0)
);

CREATE INDEX "ai_usage_events_user_created_idx"
  ON "ai_usage_events" ("user_id", "created_at");

CREATE INDEX "ai_usage_events_meeting_pipeline_idx"
  ON "ai_usage_events" ("meeting_id", "pipeline");
