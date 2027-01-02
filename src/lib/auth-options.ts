import type { BetterAuthOptions } from "better-auth";

import { resolveEmailConfig, sendEmail } from "@/lib/email";
import { buildVerificationEmail } from "@/lib/verification-email";
import type { OAuthSocialProviders } from "@/lib/oauth-providers";

interface AuthOptionsInput {
  database: BetterAuthOptions["database"];
  socialProviders: OAuthSocialProviders;
  send?: typeof sendEmail;
  env?: Record<string, string | undefined>;
}

/**
 * Security settings for sign-in. Kept apart from the database wiring so the
 * tests exercise exactly what production runs.
 */
export function createAuthOptions({
  database,
  socialProviders,
  send = sendEmail,
  env = process.env,
}: AuthOptionsInput) {
  return {
    database,
    ...(Object.keys(socialProviders).length > 0 ? { socialProviders } : {}),
    account: {
      accountLinking: {
        // A provider identity is never attached to an existing user just
        // because the email matches. Linking needs a signed-in user.
        disableImplicitLinking: true,
        trustedProviders: [],
        allowDifferentEmails: false,
      },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 10,
      requireEmailVerification: true,
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: true,
      autoSignInAfterVerification: false,
      expiresIn: 60 * 60,
      async sendVerificationEmail({
        user,
        url,
      }: {
        user: { email: string; name: string };
        url: string;
      }) {
        const result = await send(
          buildVerificationEmail({ to: user.email, name: user.name, url }),
          { env }
        );
        if (!result.ok) {
          // Never include the link: anyone holding it can verify the account.
          console.error("[auth] Could not send verification email", {
            provider: result.provider,
            error: result.error,
          });
        } else if (
          env.NODE_ENV !== "production" &&
          resolveEmailConfig(env).provider === "console"
        ) {
          console.info(`[auth] Development verification link: ${url}`);
        }
      },
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/sign-up/email": { window: 60, max: 5 },
        "/sign-in/social": { window: 60, max: 10 },
        "/request-password-reset": { window: 60, max: 5 },
        "/reset-password": { window: 60, max: 5 },
        "/send-verification-email": { window: 60, max: 5 },
      },
    },
  } satisfies BetterAuthOptions;
}
