CREATE TABLE IF NOT EXISTS "usage_limits" (
	"scope_key" text NOT NULL,
	"action" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_limits_scope_key_action_pk" PRIMARY KEY("scope_key","action")
);
