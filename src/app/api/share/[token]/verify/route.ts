import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import {
  MAX_PASSCODE_LENGTH,
  MIN_PASSCODE_LENGTH,
  SHARE_COOKIE_NAME,
  SHARE_SESSION_TTL_SECONDS,
} from "@/modules/meetings/server/share-links";
import { verifyPublicSharePasscode } from "@/modules/meetings/server/share-links-service";
import { resolveShareRateLimitBucket } from "@/modules/meetings/server/share-rate-limit";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
} as const;

const passcodeBodySchema = z.object({
  passcode: z
    .string()
    .trim()
    .min(MIN_PASSCODE_LENGTH)
    .max(MAX_PASSCODE_LENGTH),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ token: string }> }
) {
  const { token } = await context.params;
  let parsedBody: z.infer<typeof passcodeBodySchema>;

  try {
    const json = (await req.json()) as unknown;
    const result = passcodeBodySchema.safeParse(json);
    if (!result.success) {
      return NextResponse.json(
        { error: "Please enter a valid passcode." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    parsedBody = result.data;
  } catch {
    return NextResponse.json(
      { error: "Invalid request body." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const rateLimitBucket = resolveShareRateLimitBucket(req.headers);
  const verification = await verifyPublicSharePasscode({
    token,
    passcode: parsedBody.passcode,
    rateLimitBucket,
  });

  if (!verification.ok) {
    return NextResponse.json(
      { error: verification.error },
      { status: verification.status, headers: NO_STORE_HEADERS }
    );
  }

  const res = NextResponse.json(
    { ok: true },
    { status: 200, headers: NO_STORE_HEADERS }
  );
  res.cookies.set(SHARE_COOKIE_NAME, verification.cookieValue, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: `/share/${encodeURIComponent(token)}`,
    maxAge: SHARE_SESSION_TTL_SECONDS,
  });

  return res;
}
