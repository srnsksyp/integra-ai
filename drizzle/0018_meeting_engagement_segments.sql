CREATE TYPE "public"."meeting_engagement_sentiment" AS ENUM (
  'positive',
  'neutral',
  'tense',
  'question_heavy'
);

CREATE TABLE "meeting_engagement_segments" (
  "id" text PRIMARY KEY NOT NULL,
  "meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
  "segment_index" integer NOT NULL,
  "start_ms" bigint NOT NULL,
  "end_ms" bigint NOT NULL,
  "sentiment" "meeting_engagement_sentiment" NOT NULL,
  "engagement_score" real NOT NULL,
  "topic_label" text NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "meeting_engagement_segments_index_non_negative"
    CHECK ("segment_index" >= 0),
  CONSTRAINT "meeting_engagement_segments_start_non_negative"
    CHECK ("start_ms" >= 0),
  CONSTRAINT "meeting_engagement_segments_end_gt_start"
    CHECK ("end_ms" > "start_ms"),
  CONSTRAINT "meeting_engagement_segments_score_range"
    CHECK ("engagement_score" >= 0 AND "engagement_score" <= 1)
);

CREATE UNIQUE INDEX "meeting_engagement_segments_meeting_segment_idx"
  ON "meeting_engagement_segments" ("meeting_id", "segment_index");
