import { z } from "zod";

const required = z.string().trim().min(1);

// Only variables the server cannot run without. OAuth credentials are optional
// and are configured in auth.ts.
const serverEnvSchema = z.object({
  DATABASE_URL: required,
  BETTER_AUTH_SECRET: required,
  NEXT_PUBLIC_STREAM_VIDEO_API_KEY: required,
  STREAM_VIDEO_SECRET_KEY: required,
  NEXT_PUBLIC_STREAM_CHAT_API_KEY: required,
  STREAM_CHAT_SECRET_KEY: required,
  OPENAI_API_KEY: required,
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

/**
 * Validate the server variables and name every missing one in a single error.
 * Values are never included in the message, because most of them are secrets.
 */
export function parseServerEnv(
  source: Record<string, string | undefined>
): ServerEnv {
  const result = serverEnvSchema.safeParse(source);
  if (result.success) return result.data;

  const missing = [
    ...new Set(result.error.issues.map((issue) => issue.path.join("."))),
  ];
  throw new Error(
    `Missing or empty environment variables: ${missing.join(", ")}. ` +
      "Copy env.example to .env.local and fill them in."
  );
}
