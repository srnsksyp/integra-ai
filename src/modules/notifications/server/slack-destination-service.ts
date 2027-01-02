import { TRPCError } from "@trpc/server";

import {
  fetchSlackOAuthChannels,
  revokeSlackOAuthToken,
  SlackApiError,
  type FetchLike,
  type SlackChannelItem,
} from "./slack-api";
import { decryptSlackCredentialsWithKeys } from "./slack-crypto";
import {
  formatOAuthMaskedDestination,
  normalizeEnabledEvents,
  validateSlackChannelId,
} from "./slack-validation";
import type { SlackAuthMode, SlackIntegrationStatus } from "./slack-dispatch-core";

export interface SlackIntegrationRow {
  id: string;
  userId: string;
  authMode: SlackAuthMode;
  status: SlackIntegrationStatus;
  teamId: string | null;
  teamName: string | null;
  channelId: string | null;
  channelName: string | null;
  maskedDestination: string;
  encryptedCredentials: string;
  enabledEvents: string[];
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function isPostgresUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

export function computeUpdatedDestinationFields(
  existing: Pick<
    SlackIntegrationRow,
    "authMode" | "teamName" | "channelId" | "channelName" | "maskedDestination"
  >,
  input: {
    enabledEvents: readonly string[];
    channelId?: string | null;
    channelName?: string | null;
  },
  now: Date = new Date()
) {
  if (input.channelId && !validateSlackChannelId(input.channelId)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Invalid Slack channel ID.",
    });
  }

  const nextChannelId =
    input.channelId !== undefined
      ? input.channelId?.trim() || null
      : existing.channelId;
  const nextChannelName =
    input.channelName !== undefined
      ? input.channelName?.trim() || null
      : existing.channelName;

  const nextMaskedDestination =
    existing.authMode === "oauth"
      ? formatOAuthMaskedDestination(nextChannelName, existing.teamName)
      : existing.maskedDestination;

  return {
    enabledEvents: normalizeEnabledEvents(input.enabledEvents),
    channelId: nextChannelId,
    channelName: nextChannelName,
    maskedDestination: nextMaskedDestination,
    updatedAt: now,
  };
}

export async function listSlackOAuthChannelsWithDeps(options: {
  integration: Pick<
    SlackIntegrationRow,
    "authMode" | "status" | "encryptedCredentials"
  > | null;
  getEncryptionSecrets: () => string | readonly string[];
  fetchFn?: FetchLike;
  timeoutMs?: number;
  maxPages?: number;
}): Promise<SlackChannelItem[]> {
  const { integration } = options;
  if (
    !integration ||
    integration.status !== "active" ||
    integration.authMode !== "oauth"
  ) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Active Slack OAuth integration not found.",
    });
  }

  let credentials;
  try {
    credentials = decryptSlackCredentialsWithKeys(
      integration.encryptedCredentials,
      options.getEncryptionSecrets()
    );
  } catch {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message:
        "Unable to decrypt stored Slack credentials. Verify encryption key configuration or reconnect the integration.",
    });
  }

  if (credentials.authMode !== "oauth") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Integration does not use OAuth credentials.",
    });
  }

  try {
    return await fetchSlackOAuthChannels({
      botToken: credentials.botToken,
      fetchFn: options.fetchFn,
      timeoutMs: options.timeoutMs,
      maxPages: options.maxPages,
    });
  } catch (error) {
    if (error instanceof SlackApiError) {
      throw new TRPCError({
        code: error.isTimeout ? "TIMEOUT" : "BAD_GATEWAY",
        message: error.message,
      });
    }
    throw new TRPCError({
      code: "BAD_GATEWAY",
      message: "Unable to fetch Slack channels.",
    });
  }
}

export interface RevokeDestinationDeps {
  findActiveIntegration: (
    id: string,
    userId: string
  ) => Promise<SlackIntegrationRow | null>;
  markIntegrationRevoked: (
    id: string,
    userId: string,
    now: Date
  ) => Promise<SlackIntegrationRow | null>;
  markPendingDeliveriesSkipped: (
    integrationId: string,
    userId: string,
    now: Date
  ) => Promise<void>;
  /**
   * Optional transactional helper that revokes the integration and skips its
   * pending deliveries atomically under the same per-integration lock used by
   * send admission.
   */
  revokeAndSkipAtomically?: (
    id: string,
    userId: string,
    now: Date
  ) => Promise<SlackIntegrationRow | null>;
  /**
   * Checks whether another active OAuth integration for the same user shares
   * the same workspace (`teamId`) or bot token so `auth.revoke` is only called
   * when disconnecting the last active destination for that workspace token.
   */
  hasOtherActiveOAuthToken?: (input: {
    userId: string;
    teamId: string | null;
    excludeIntegrationId: string;
    botToken: string;
  }) => Promise<boolean>;
  getEncryptionSecrets: () => string | readonly string[];
  fetchFn?: FetchLike;
  revokeTimeoutMs?: number;
  now?: Date;
}

export async function revokeSlackDestinationWithDeps(
  deps: RevokeDestinationDeps,
  input: { id: string; userId: string }
): Promise<SlackIntegrationRow> {
  const now = deps.now ?? new Date();
  const existing = await deps.findActiveIntegration(input.id, input.userId);
  if (!existing || existing.status !== "active") {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Active Slack destination not found.",
    });
  }

  // Always revoke and wipe encrypted credentials locally first so local
  // cancellation and credential deletion are guaranteed even if remote
  // Slack auth.revoke fails, times out, or is skipped because another active
  // destination shares the workspace bot token.
  let revoked: SlackIntegrationRow | null;
  if (deps.revokeAndSkipAtomically) {
    revoked = await deps.revokeAndSkipAtomically(input.id, input.userId, now);
    if (!revoked) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Active Slack destination not found.",
      });
    }
  } else {
    revoked = await deps.markIntegrationRevoked(input.id, input.userId, now);
    if (!revoked) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Active Slack destination not found.",
      });
    }
    await deps.markPendingDeliveriesSkipped(revoked.id, input.userId, now);
  }

  if (existing.authMode === "oauth" && existing.encryptedCredentials) {
    try {
      const credentials = decryptSlackCredentialsWithKeys(
        existing.encryptedCredentials,
        deps.getEncryptionSecrets()
      );
      if (credentials.authMode === "oauth") {
        const sharedWithOtherActive = deps.hasOtherActiveOAuthToken
          ? await deps.hasOtherActiveOAuthToken({
              userId: input.userId,
              teamId: existing.teamId,
              excludeIntegrationId: revoked.id,
              botToken: credentials.botToken,
            })
          : false;

        if (!sharedWithOtherActive) {
          const revokeResult = await revokeSlackOAuthToken({
            botToken: credentials.botToken,
            fetchFn: deps.fetchFn,
            timeoutMs: deps.revokeTimeoutMs ?? 5_000,
          });
          if (!revokeResult.ok && revokeResult.errorMessage) {
            console.warn("Best-effort Slack auth.revoke did not succeed", {
              integrationId: revoked.id,
              reason: revokeResult.errorMessage,
            });
          }
        }
      }
    } catch {
      console.warn(
        "Skipped remote Slack auth.revoke because local credentials could not be decrypted",
        { integrationId: revoked.id }
      );
    }
  }

  return revoked;
}
