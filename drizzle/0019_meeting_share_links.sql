CREATE TABLE "meeting_share_links" (
  "id" text PRIMARY KEY NOT NULL,
  "meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
  "created_by_user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "token_hash" text NOT NULL,
  "label" text NOT NULL,
  "include_decisions" boolean NOT NULL DEFAULT false,
  "include_tasks" boolean NOT NULL DEFAULT false,
  "passcode_hash" text,
  "expires_at" timestamp,
  "revoked_at" timestamp,
  "view_count" integer NOT NULL DEFAULT 0,
  "last_viewed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "meeting_share_links_view_count_non_negative"
    CHECK ("view_count" >= 0)
);

CREATE UNIQUE INDEX "meeting_share_links_token_hash_idx"
  ON "meeting_share_links" ("token_hash");

CREATE INDEX "meeting_share_links_meeting_owner_created_idx"
  ON "meeting_share_links" ("meeting_id", "created_by_user_id", "created_at");
