import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db } from "@/db";
import { env } from "@/lib/env";

import * as schema from "@/db/schema";
import { getOAuthProviderConfiguration } from "@/lib/oauth-providers";

const oauthConfiguration = getOAuthProviderConfiguration(process.env);

for (const warning of oauthConfiguration.warnings) {
  console.warn(`[auth] ${warning}`);
}

export const auth = betterAuth({
  secret: env.BETTER_AUTH_SECRET,
  ...(oauthConfiguration.availableProviders.length > 0
    ? { socialProviders: oauthConfiguration.socialProviders }
    : {}),
  rateLimit: {
    enabled: true,
    storage: "database",
    customRules: {
      "/sign-in/email": { window: 60, max: 5 },
      "/sign-up/email": { window: 60, max: 5 },
      "/forget-password": { window: 60, max: 5 },
      "/reset-password": { window: 60, max: 5 },
      "/send-verification-email": { window: 60, max: 5 },
    },
  },
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 10,
  },
  database: drizzleAdapter(db, {
    provider: "pg",
    schema: {
      ...schema,
    },
  }),
});
