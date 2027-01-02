import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";

import { db } from "@/db";
import { slackIntegrations, slackOauthStates } from "@/db/schema";
import { auth } from "@/lib/auth";
import {
  buildSignInRedirectUrl,
  createDefaultOAuthEnvDeps,
  getConfiguredAppOrigin,
  handleSlackOAuthCallbackWithDeps,
  isSecureSlackCookie,
  SLACK_OAUTH_COOKIE_NAME,
  SLACK_OAUTH_COOKIE_PATH,
} from "@/modules/notifications/server/slack-oauth";

function redirectResponse(target: string, clearCookie: boolean, secureCookie: boolean) {
  const response = target.startsWith("/")
    ? new NextResponse(null, {
        status: 302,
        headers: { Location: target },
      })
    : NextResponse.redirect(target);

  if (clearCookie) {
    response.cookies.set(SLACK_OAUTH_COOKIE_NAME, "", {
      httpOnly: true,
      sameSite: "lax",
      secure: secureCookie,
      path: SLACK_OAUTH_COOKIE_PATH,
      maxAge: 0,
    });
  }

  return response;
}

export async function GET(req: NextRequest) {
  const session = await auth.api.getSession({
    headers: req.headers,
  });

  const envDeps = createDefaultOAuthEnvDeps();
  const appOrigin = getConfiguredAppOrigin();
  const secureCookie = isSecureSlackCookie(envDeps.getRedirectUri());

  if (!session) {
    return redirectResponse(
      buildSignInRedirectUrl(appOrigin),
      false,
      secureCookie
    );
  }

  const result = await handleSlackOAuthCallbackWithDeps(
    {
      ...envDeps,
      consumeState: async ({ nonce, userId, now }) => {
        const consumed = await db
          .update(slackOauthStates)
          .set({ usedAt: now })
          .where(
            and(
              eq(slackOauthStates.nonce, nonce),
              eq(slackOauthStates.userId, userId),
              isNull(slackOauthStates.usedAt),
              gt(slackOauthStates.expiresAt, now)
            )
          )
          .returning({ id: slackOauthStates.id });

        return consumed.length === 1;
      },
      upsertOAuthIntegration: async (input) => {
        if (input.teamId && input.channelId) {
          await db
            .insert(slackIntegrations)
            .values({
              userId: input.userId,
              authMode: "oauth",
              status: "active",
              teamId: input.teamId,
              teamName: input.teamName,
              channelId: input.channelId,
              channelName: input.channelName,
              maskedDestination: input.maskedDestination,
              encryptedCredentials: input.encryptedCredentials,
              enabledEvents: [],
            })
            .onConflictDoUpdate({
              target: [
                slackIntegrations.userId,
                slackIntegrations.teamId,
                slackIntegrations.channelId,
              ],
              targetWhere: sql`${slackIntegrations.authMode} = 'oauth' AND ${slackIntegrations.status} = 'active' AND ${slackIntegrations.teamId} IS NOT NULL AND ${slackIntegrations.channelId} IS NOT NULL`,
              set: {
                teamName: input.teamName,
                channelName: input.channelName,
                maskedDestination: input.maskedDestination,
                encryptedCredentials: input.encryptedCredentials,
                updatedAt: new Date(),
              },
            });
          return;
        }

        await db.insert(slackIntegrations).values({
          userId: input.userId,
          authMode: "oauth",
          status: "active",
          teamId: input.teamId,
          teamName: input.teamName,
          channelId: input.channelId,
          channelName: input.channelName,
          maskedDestination: input.maskedDestination,
          encryptedCredentials: input.encryptedCredentials,
          enabledEvents: [],
        });
      },
    },
    {
      userId: session.user.id,
      oauthError: req.nextUrl.searchParams.get("error"),
      code: req.nextUrl.searchParams.get("code"),
      state: req.nextUrl.searchParams.get("state"),
      cookieNonce: req.cookies.get(SLACK_OAUTH_COOKIE_NAME)?.value,
    }
  );

  return redirectResponse(
    result.redirectTo,
    result.clearCookie,
    secureCookie
  );
}
