import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { notFound } from "next/navigation";

import { SHARE_COOKIE_NAME } from "@/modules/meetings/server/share-links";
import { resolvePublicShareLink } from "@/modules/meetings/server/share-links-service";
import { resolveShareRateLimitBucket } from "@/modules/meetings/server/share-rate-limit";
import { ShareUnavailableState } from "@/modules/meetings/ui/components/share-unavailable-state";
import {
  PublicShareView,
  SharePasscodeForm,
} from "@/modules/meetings/ui/components/public-share-view";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Shared Meeting Summary — Integra.AI",
  robots: {
    index: false,
    follow: false,
    nocache: true,
  },
};

export default async function PublicSharePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const [cookieStore, reqHeaders] = await Promise.all([cookies(), headers()]);

  const resolution = await resolvePublicShareLink({
    token,
    rateLimitBucket: resolveShareRateLimitBucket(reqHeaders),
    accessCookieValue: cookieStore.get(SHARE_COOKIE_NAME)?.value,
  });

  if (resolution.status === "rate_limited") {
    return (
      <ShareUnavailableState reason="Too many requests. Please wait a moment and try again." />
    );
  }

  if (resolution.status === "unavailable") {
    notFound();
  }

  if (resolution.status === "passcode_required") {
    return <SharePasscodeForm token={token} />;
  }

  return <PublicShareView data={resolution.payload} />;
}
