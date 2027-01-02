CREATE TABLE "meeting_chapters" (
  "id" text PRIMARY KEY NOT NULL,
  "meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
  "title" text NOT NULL,
  "summary" text NOT NULL,
  "start_ms" bigint NOT NULL,
  "end_ms" bigint NOT NULL,
  "order_index" integer NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "meeting_chapters_start_non_negative"
    CHECK ("start_ms" >= 0),
  CONSTRAINT "meeting_chapters_end_gte_start"
    CHECK ("end_ms" >= "start_ms"),
  CONSTRAINT "meeting_chapters_order_non_negative"
    CHECK ("order_index" >= 0)
);

CREATE UNIQUE INDEX "meeting_chapters_meeting_order_idx"
  ON "meeting_chapters" ("meeting_id", "order_index");
