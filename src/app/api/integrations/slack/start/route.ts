import { NextRequest, NextResponse } from "next/server";

import { db } from "@/db";
import { slackOauthStates } from "@/db/schema";
import { auth } from "@/lib/auth";
import { getSlackOAuthStateSecret } from "@/modules/notifications/server/slack-crypto";
import {
  buildSignInRedirectUrl,
  getConfiguredAppOrigin,
  getOAuthRedirectUri,
  SLACK_OAUTH_COOKIE_NAME,
  SLACK_OAUTH_COOKIE_PATH,
  startSlackOAuthWithDeps,
} from "@/modules/notifications/server/slack-oauth";

function redirectToLocation(target: string) {
  if (target.startsWith("/")) {
    return new NextResponse(null, {
      status: 302,
      headers: { Location: target },
    });
  }
  return NextResponse.redirect(target);
}

export async function GET(req: NextRequest) {
  const session = await auth.api.getSession({
    headers: req.headers,
  });

  const appOrigin = getConfiguredAppOrigin();

  if (!session) {
    return redirectToLocation(buildSignInRedirectUrl(appOrigin));
  }

  const result = await startSlackOAuthWithDeps(
    {
      getClientId: () => process.env.SLACK_CLIENT_ID?.trim() || null,
      getClientSecret: () => process.env.SLACK_CLIENT_SECRET?.trim() || null,
      getAppOrigin: () => appOrigin,
      getRedirectUri: () => getOAuthRedirectUri(),
      getStateSecret: () => getSlackOAuthStateSecret(),
      saveState: async ({ userId, nonce, expiresAt }) => {
        await db.insert(slackOauthStates).values({
          userId,
          nonce,
          expiresAt,
        });
      },
    },
    session.user.id
  );

  if (!result.ok) {
    return redirectToLocation(result.redirectTo);
  }

  const response = NextResponse.redirect(result.authorizeUrl);
  response.cookies.set(SLACK_OAUTH_COOKIE_NAME, result.cookieNonce, {
    httpOnly: true,
    sameSite: "lax",
    secure: result.secureCookie,
    path: SLACK_OAUTH_COOKIE_PATH,
    maxAge: result.cookieMaxAgeSeconds,
  });
  return response;
}
