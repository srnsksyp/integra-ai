
CREATE TYPE "meeting_transcript_translation_status" AS ENUM ('pending','processing','completed','failed');
--> statement-breakpoint
CREATE TABLE "meeting_transcript_translations" (
  "id" text PRIMARY KEY NOT NULL,
  "meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "target_language" text NOT NULL,
  "status" "meeting_transcript_translation_status" DEFAULT 'pending' NOT NULL,
  "source_hash" text NOT NULL,
  "segments" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "summary" text,
  "error" text,
  "attempt_count" integer DEFAULT 0 NOT NULL,
  "requested_at" timestamp DEFAULT now() NOT NULL,
  "started_at" timestamp,
  "completed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "meeting_transcript_translations_language_check" CHECK ("target_language" IN ('en','es','hi','fr','de','pt','ja','ar')),
  CONSTRAINT "meeting_transcript_translations_attempt_check" CHECK ("attempt_count" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_transcript_translations_meeting_language_unique" ON "meeting_transcript_translations" ("meeting_id","target_language");
--> statement-breakpoint
CREATE INDEX "meeting_transcript_translations_user_status_idx" ON "meeting_transcript_translations" ("user_id","status");
