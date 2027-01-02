import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db } from "@/db";

import * as schema from "@/db/schema";
import { createAuthOptions } from "@/lib/auth-options";
import { getOAuthProviderConfiguration } from "@/lib/oauth-providers";

const oauthConfiguration = getOAuthProviderConfiguration(process.env);

for (const warning of oauthConfiguration.warnings) {
  console.warn(`[auth] ${warning}`);
}

export const auth = betterAuth(
  createAuthOptions({
    socialProviders: oauthConfiguration.socialProviders,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: {
        ...schema,
      },
    }),
  })
);
