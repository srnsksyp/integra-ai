import { personalWorkspaceId, requireMeetingPermission, WORKSPACE_COOKIE } from "@/modules/workspaces/server/access";
import { NextRequest, NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import {
  MEDIA_ASSET_TYPES,
  redactSignedUrlsInText,
  type MediaAssetType,
} from "@/modules/meetings/server/media-access";
import {
  authorizeMediaDownload,
  extractRequestContext,
  refreshStreamProviderUrl,
} from "@/modules/meetings/server/media-access-service";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
} as const;

function isMediaAssetType(value: string): value is MediaAssetType {
  return (MEDIA_ASSET_TYPES as readonly string[]).includes(value);
}

function buildSafeFilename(meetingId: string, asset: MediaAssetType): string {
  const safeId = meetingId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "meeting";
  return asset === "recording"
    ? `meeting-${safeId}-recording.mp4`
    : `meeting-${safeId}-transcript.jsonl`;
}

function resolveSafeContentType(
  rawContentType: string | null,
  asset: MediaAssetType
): { contentType: string; forceAttachment: boolean } {
  const mime = rawContentType?.split(";")[0]?.trim().toLowerCase() ?? "";

  if (asset === "recording") {
    if (mime.startsWith("video/") || mime === "application/octet-stream") {
      return { contentType: rawContentType!.trim(), forceAttachment: false };
    }
    return { contentType: "video/mp4", forceAttachment: true };
  }

  if (
    mime === "application/x-ndjson" ||
    mime === "application/json" ||
    mime === "text/plain" ||
    mime === "text/vtt"
  ) {
    return { contentType: rawContentType!.trim(), forceAttachment: false };
  }

  return {
    contentType: "application/x-ndjson; charset=utf-8",
    forceAttachment: true,
  };
}

async function fetchUpstreamMedia(
  url: string,
  rangeHeader: string | null,
  signal: AbortSignal
) {
  const headers = new Headers();
  if (rangeHeader) {
    headers.set("Range", rangeHeader);
  }

  return fetch(url, {
    headers,
    signal,
    cache: "no-store",
    redirect: "error",
  });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ meetingId: string; asset: string }> }
) {
  const { meetingId: rawMeetingId, asset: rawAsset } = await context.params;
  const meetingId = rawMeetingId?.trim();

  if (!meetingId) {
    return NextResponse.json(
      { error: "Missing meetingId" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (!isMediaAssetType(rawAsset)) {
    return NextResponse.json(
      { error: "Unsupported media asset type" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const session = await auth.api.getSession({
    headers: req.headers,
  });

  const token = req.nextUrl.searchParams.get("token");
  const downloadParam = req.nextUrl.searchParams.get("download");
  const isDownload = downloadParam === "1" || downloadParam === "true";

  if (session?.user) {
    try {
      await requireMeetingPermission(session.user.id, req.cookies.get(WORKSPACE_COOKIE)?.value ?? personalWorkspaceId(session.user.id), meetingId, isDownload ? "export" : "view");
    } catch {
      return NextResponse.json({ error: "Meeting access denied" }, { status: 403, headers: NO_STORE_HEADERS });
    }
  }

  let authResult: Awaited<ReturnType<typeof authorizeMediaDownload>>;
  try {
    authResult = await authorizeMediaDownload({
      meetingId,
      asset: rawAsset,
      actorUserId: session?.user?.id ?? null,
      token,
      context: extractRequestContext(req.headers),
    });
  } catch (error) {
    console.error("Media authorization failed", {
      meetingId,
      asset: rawAsset,
      error: redactSignedUrlsInText(
        error instanceof Error ? error.message : String(error)
      ),
    });
    return NextResponse.json(
      { error: "Media access service is temporarily unavailable." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }

  if (!authResult.ok) {
    return NextResponse.json(
      {
        error: authResult.message,
        reason: authResult.reason,
      },
      { status: authResult.status, headers: NO_STORE_HEADERS }
    );
  }

  const rangeHeader = req.headers.get("range");

  try {
    let upstream = await fetchUpstreamMedia(
      authResult.providerUrl,
      rangeHeader,
      req.signal
    );

    if ([401, 403, 404, 410].includes(upstream.status)) {
      await upstream.body?.cancel();
      const refreshedUrl = await refreshStreamProviderUrl(meetingId, rawAsset);
      if (refreshedUrl && refreshedUrl !== authResult.providerUrl) {
        upstream = await fetchUpstreamMedia(
          refreshedUrl,
          rangeHeader,
          req.signal
        );
      }
    }

    if (!upstream.ok) {
      await upstream.body?.cancel();
      const status =
        upstream.status === 404 || upstream.status === 410 ? 404 : 502;
      return NextResponse.json(
        {
          error:
            status === 404
              ? `${rawAsset === "recording" ? "Recording" : "Transcript"} asset is missing or no longer available.`
              : `Unable to retrieve ${rawAsset} from media provider.`,
        },
        { status, headers: NO_STORE_HEADERS }
      );
    }

    const responseHeaders = new Headers(NO_STORE_HEADERS);
    const { contentType, forceAttachment } = resolveSafeContentType(
      upstream.headers.get("content-type"),
      rawAsset
    );
    responseHeaders.set("Content-Type", contentType);

    for (const headerName of [
      "content-length",
      "content-range",
      "accept-ranges",
    ]) {
      const value = upstream.headers.get(headerName);
      if (value) {
        responseHeaders.set(headerName, value);
      }
    }

    responseHeaders.set(
      "Content-Disposition",
      isDownload || forceAttachment
        ? `attachment; filename="${buildSafeFilename(meetingId, rawAsset)}"`
        : "inline"
    );

    return new NextResponse(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (error) {
    console.error("Failed to proxy meeting media asset", {
      meetingId,
      asset: rawAsset,
      error: redactSignedUrlsInText(
        error instanceof Error ? error.message : String(error)
      ),
    });

    return NextResponse.json(
      { error: "Unable to stream the requested media asset." },
      { status: 502, headers: NO_STORE_HEADERS }
    );
  }
}
