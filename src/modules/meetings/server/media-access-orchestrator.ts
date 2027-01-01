import {
  buildSignedMediaProxyPath,
  evaluateMediaAccess,
  redactSignedUrlsInText,
  sanitizeMediaAuditEntry,
  signMediaAccessToken,
  verifyMediaAccessToken,
  type MediaAccessAction,
  type MediaAccessOutcome,
  type MediaAssetType,
  type MediaAuditEntryInput,
  type MeetingAccessTarget,
  type MeetingMediaPolicy,
  type WorkspaceMediaRole,
} from "./media-access";

export interface MeetingMediaRecord {
  meeting: MeetingAccessTarget;
  policy: Partial<MeetingMediaPolicy> | null;
  workspaceRole?: WorkspaceMediaRole | null;
}

export interface MediaAccessRequestContext {
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface MediaAccessOrchestratorDeps {
  loadMeetingRecord: (meetingId: string, actorUserId?: string) => Promise<MeetingMediaRecord | null>;
  writeAuditLog: (
    entry: ReturnType<typeof sanitizeMediaAuditEntry>
  ) => Promise<void>;
  getSigningSecret: () => string;
  nowMs?: () => number;
}

async function safeWriteAudit(
  writeAuditLog: MediaAccessOrchestratorDeps["writeAuditLog"],
  input: MediaAuditEntryInput
) {
  try {
    await writeAuditLog(sanitizeMediaAuditEntry(input));
  } catch (error) {
    console.error("Failed to record media access audit log", {
      targetMeetingId: input.targetMeetingId,
      action: input.action,
      outcome: input.outcome,
      error: redactSignedUrlsInText(
        error instanceof Error ? error.message : String(error)
      ),
    });
  }
}

export type IssueSignedMediaUrlResult =
  | {
      ok: true;
      url: string;
      expiresAt: string;
      asset: MediaAssetType;
      policyVersion: number;
      tokenId: string;
    }
  | {
      ok: false;
      status: 401 | 403 | 404 | 502;
      reason: string;
      message: string;
    };

export async function issueSignedMediaUrlWithDeps(
  deps: MediaAccessOrchestratorDeps,
  params: {
    meetingId: string;
    actorUserId: string | null | undefined;
    asset: MediaAssetType;
    download?: boolean;
    context?: MediaAccessRequestContext;
  }
): Promise<IssueSignedMediaUrlResult> {
  const record = params.actorUserId
    ? await deps.loadMeetingRecord(params.meetingId, params.actorUserId)
    : null;

  const evaluation = evaluateMediaAccess({
    actorUserId: params.actorUserId,
    meeting: record?.meeting ?? null,
    policy: record?.policy ?? null,
    asset: params.asset,
    workspaceRole: record?.workspaceRole,
  });

  if (!evaluation.allowed) {
    await safeWriteAudit(deps.writeAuditLog, {
      meetingExists: Boolean(record?.meeting),
      targetMeetingId: params.meetingId,
      actorUserId: params.actorUserId ?? null,
      assetType: params.asset,
      action: "issue_url",
      outcome: "denied",
      denialReason: evaluation.reason,
      policyVersion: evaluation.policy?.policyVersion ?? null,
      ipAddress: params.context?.ipAddress,
      userAgent: params.context?.userAgent,
    });

    return {
      ok: false,
      status: evaluation.status,
      reason: evaluation.reason,
      message: evaluation.message,
    };
  }

  const secret = deps.getSigningSecret();
  const signed = signMediaAccessToken({
    meetingId: record!.meeting.id,
    userId: params.actorUserId!,
    asset: params.asset,
    policyVersion: evaluation.policy.policyVersion,
    ttlSeconds: evaluation.policy.ttlSeconds,
    secret,
    nowMs: deps.nowMs?.(),
  });

  await safeWriteAudit(deps.writeAuditLog, {
    meetingExists: true,
    targetMeetingId: record!.meeting.id,
    actorUserId: params.actorUserId!,
    assetType: params.asset,
    action: "issue_url",
    outcome: "allowed",
    policyVersion: evaluation.policy.policyVersion,
    tokenId: signed.tokenId,
    ipAddress: params.context?.ipAddress,
    userAgent: params.context?.userAgent,
  });

  return {
    ok: true,
    url: buildSignedMediaProxyPath(
      record!.meeting.id,
      params.asset,
      signed.token,
      { download: params.download }
    ),
    expiresAt: signed.expiresAt.toISOString(),
    asset: params.asset,
    policyVersion: evaluation.policy.policyVersion,
    tokenId: signed.tokenId,
  };
}

export type AuthorizeMediaDownloadResult =
  | {
      ok: true;
      providerUrl: string;
      policyVersion: number;
      tokenId: string;
    }
  | {
      ok: false;
      status: 401 | 403 | 404 | 502;
      reason: string;
      message: string;
    };

export async function authorizeMediaDownloadWithDeps(
  deps: MediaAccessOrchestratorDeps,
  params: {
    meetingId: string;
    asset: MediaAssetType;
    actorUserId: string | null | undefined;
    token: string | null | undefined;
    action?: MediaAccessAction;
    context?: MediaAccessRequestContext;
  }
): Promise<AuthorizeMediaDownloadResult> {
  const action: MediaAccessAction = params.action ?? "download";

  if (!params.actorUserId) {
    await safeWriteAudit(deps.writeAuditLog, {
      meetingExists: false,
      targetMeetingId: params.meetingId,
      actorUserId: null,
      assetType: params.asset,
      action,
      outcome: "denied",
      denialReason: "unauthorized",
      ipAddress: params.context?.ipAddress,
      userAgent: params.context?.userAgent,
    });
    return {
      ok: false,
      status: 401,
      reason: "unauthorized",
      message: "Authentication is required to access meeting media.",
    };
  }

  const record = await deps.loadMeetingRecord(params.meetingId, params.actorUserId);
  const evaluation = evaluateMediaAccess({
    actorUserId: params.actorUserId,
    meeting: record?.meeting ?? null,
    policy: record?.policy ?? null,
    asset: params.asset,
    workspaceRole: record?.workspaceRole,
  });

  if (!evaluation.allowed) {
    await safeWriteAudit(deps.writeAuditLog, {
      meetingExists: Boolean(record?.meeting),
      targetMeetingId: params.meetingId,
      actorUserId: params.actorUserId,
      assetType: params.asset,
      action,
      outcome: "denied",
      denialReason: evaluation.reason,
      policyVersion: evaluation.policy?.policyVersion ?? null,
      ipAddress: params.context?.ipAddress,
      userAgent: params.context?.userAgent,
    });

    return {
      ok: false,
      status: evaluation.status,
      reason: evaluation.reason,
      message: evaluation.message,
    };
  }

  const secret = deps.getSigningSecret();
  const verification = verifyMediaAccessToken({
    token: params.token,
    expectedMeetingId: record!.meeting.id,
    expectedAsset: params.asset,
    expectedUserId: params.actorUserId,
    currentPolicyVersion: evaluation.policy.policyVersion,
    secret,
    nowMs: deps.nowMs?.(),
  });

  if (!verification.valid) {
    await safeWriteAudit(deps.writeAuditLog, {
      meetingExists: true,
      targetMeetingId: record!.meeting.id,
      actorUserId: params.actorUserId,
      assetType: params.asset,
      action,
      outcome: "denied",
      denialReason: verification.reason,
      policyVersion: evaluation.policy.policyVersion,
      tokenId: verification.tokenId ?? null,
      ipAddress: params.context?.ipAddress,
      userAgent: params.context?.userAgent,
    });

    return {
      ok: false,
      status: verification.status,
      reason: verification.reason,
      message: verification.message,
    };
  }

  await safeWriteAudit(deps.writeAuditLog, {
    meetingExists: true,
    targetMeetingId: record!.meeting.id,
    actorUserId: params.actorUserId,
    assetType: params.asset,
    action,
    outcome: "allowed",
    policyVersion: evaluation.policy.policyVersion,
    tokenId: verification.payload.jti,
    ipAddress: params.context?.ipAddress,
    userAgent: params.context?.userAgent,
  });

  return {
    ok: true,
    providerUrl: evaluation.providerUrl,
    policyVersion: evaluation.policy.policyVersion,
    tokenId: verification.payload.jti,
  };
}

export async function recordMediaAccessEventWithDeps(
  writeAuditLog: MediaAccessOrchestratorDeps["writeAuditLog"],
  input: Omit<MediaAuditEntryInput, "outcome"> & { outcome: MediaAccessOutcome }
) {
  await safeWriteAudit(writeAuditLog, input);
}
