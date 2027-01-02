import { TRPCError } from "@trpc/server";
import { and, desc, eq, ne } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import {
  emailNotificationPreferences,
  slackIntegrations,
  slackNotificationDeliveries,
} from "@/db/schema";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";
import {
  SLACK_NOTIFICATION_EVENTS,
  type SlackNotificationEventType,
} from "../types";
import {
  decryptSlackCredentialsWithKeys,
  encryptSlackCredentials,
  getSlackEncryptionSecret,
  getSlackEncryptionSecrets,
  getSlackOAuthStateSecret,
} from "./slack-crypto";
import {
  computeUpdatedDestinationFields,
  isPostgresUniqueViolation,
  listSlackOAuthChannelsWithDeps,
  revokeSlackDestinationWithDeps,
  type SlackIntegrationRow,
} from "./slack-destination-service";
import {
  createDrizzleSlackDeliveryStore,
  revokeSlackIntegrationTx,
} from "./slack-dispatch";
import { retrySlackDeliveryById } from "./slack-dispatch-core";
import { getOAuthRedirectUri } from "./slack-oauth";
import {
  buildSlackNotificationPreview,
  sanitizeErrorForLog,
} from "./slack-payload";
import {
  maskSlackWebhookUrl,
  normalizeEnabledEvents,
  validateSlackWebhookUrl,
} from "./slack-validation";

export const DEFAULT_EMAIL_NOTIFICATION_PREFERENCES = {
  enabled: false,
  meetingSummariesEnabled: true,
  riskAlertsEnabled: true,
  upcomingRemindersEnabled: true,
  digestOnly: false,
  unsubscribedAt: null as Date | null,
};

export const emailPreferencesUpdateSchema = z.object({
  enabled: z.boolean(),
  meetingSummariesEnabled: z.boolean(),
  riskAlertsEnabled: z.boolean(),
  upcomingRemindersEnabled: z.boolean(),
  digestOnly: z.boolean(),
});

export async function getEmailNotificationPreferencesForUser(userId: string) {
  const [row] = await db
    .select()
    .from(emailNotificationPreferences)
    .where(eq(emailNotificationPreferences.userId, userId));

  if (!row) {
    return {
      ...DEFAULT_EMAIL_NOTIFICATION_PREFERENCES,
    };
  }

  return {
    enabled: row.enabled,
    meetingSummariesEnabled: row.meetingSummariesEnabled,
    riskAlertsEnabled: row.riskAlertsEnabled,
    upcomingRemindersEnabled: row.upcomingRemindersEnabled,
    digestOnly: row.digestOnly,
    unsubscribedAt: row.unsubscribedAt,
  };
}

const eventTypeEnum = z.enum(SLACK_NOTIFICATION_EVENTS);

function sanitizeDestinationRow(
  row: typeof slackIntegrations.$inferSelect
) {
  return {
    id: row.id,
    authMode: row.authMode,
    status: row.status,
    teamId: row.teamId,
    teamName: row.teamName,
    channelId: row.channelId,
    channelName: row.channelName,
    maskedDestination: row.maskedDestination,
    enabledEvents: (row.enabledEvents ?? []) as SlackNotificationEventType[],
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function sanitizeDeliveryRow(
  row: typeof slackNotificationDeliveries.$inferSelect
) {
  return {
    id: row.id,
    integrationId: row.integrationId,
    meetingId: row.meetingId,
    eventType: row.eventType as SlackNotificationEventType,
    status: row.status,
    attemptCount: row.attemptCount,
    httpStatus: row.httpStatus,
    errorMessage: row.errorMessage,
    payloadPreview: row.payloadPreview,
    lastAttemptAt: row.lastAttemptAt,
    sentAt: row.sentAt,
    createdAt: row.createdAt,
  };
}

export const notificationsRouter = createTRPCRouter({
  getEmailPreferences: protectedProcedure.query(async ({ ctx }) => {
    return getEmailNotificationPreferencesForUser(ctx.auth.user.id);
  }),

  updateEmailPreferences: protectedProcedure
    .input(emailPreferencesUpdateSchema)
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const [updated] = await db
        .insert(emailNotificationPreferences)
        .values({
          userId: ctx.auth.user.id,
          enabled: input.enabled,
          meetingSummariesEnabled: input.meetingSummariesEnabled,
          riskAlertsEnabled: input.riskAlertsEnabled,
          upcomingRemindersEnabled: input.upcomingRemindersEnabled,
          digestOnly: input.digestOnly,
          unsubscribedAt: input.enabled ? null : now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: emailNotificationPreferences.userId,
          set: {
            enabled: input.enabled,
            meetingSummariesEnabled: input.meetingSummariesEnabled,
            riskAlertsEnabled: input.riskAlertsEnabled,
            upcomingRemindersEnabled: input.upcomingRemindersEnabled,
            digestOnly: input.digestOnly,
            unsubscribedAt: input.enabled ? null : now,
            updatedAt: now,
          },
        })
        .returning({
          enabled: emailNotificationPreferences.enabled,
          meetingSummariesEnabled:
            emailNotificationPreferences.meetingSummariesEnabled,
          riskAlertsEnabled: emailNotificationPreferences.riskAlertsEnabled,
          upcomingRemindersEnabled:
            emailNotificationPreferences.upcomingRemindersEnabled,
          digestOnly: emailNotificationPreferences.digestOnly,
          unsubscribedAt: emailNotificationPreferences.unsubscribedAt,
        });

      return updated;
    }),

  getOAuthStatus: protectedProcedure.query(() => {
    const clientId = process.env.SLACK_CLIENT_ID?.trim();
    const clientSecret = process.env.SLACK_CLIENT_SECRET?.trim();
    const redirectUri = getOAuthRedirectUri();
    return {
      oauthConfigured: Boolean(clientId && clientSecret && redirectUri),
    };
  }),

  startOAuth: protectedProcedure.mutation(() => {
    const clientId = process.env.SLACK_CLIENT_ID?.trim();
    const clientSecret = process.env.SLACK_CLIENT_SECRET?.trim();
    const redirectUri = getOAuthRedirectUri();

    if (!clientId || !clientSecret || !redirectUri) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Slack OAuth is not configured on this server. Use an Incoming Webhook URL or configure SLACK_CLIENT_ID and SLACK_CLIENT_SECRET.",
      });
    }

    try {
      getSlackOAuthStateSecret();
    } catch (error) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: sanitizeErrorForLog(error),
      });
    }

    // Route through GET /api/integrations/slack/start so the server sets the
    // HttpOnly SameSite=Lax OAuth nonce cookie directly on the HTTP redirect.
    return { url: "/api/integrations/slack/start" };
  }),

  listDestinations: protectedProcedure.query(async ({ ctx }) => {
    const rows = await db
      .select()
      .from(slackIntegrations)
      .where(eq(slackIntegrations.userId, ctx.auth.user.id))
      .orderBy(desc(slackIntegrations.createdAt));

    return rows.map(sanitizeDestinationRow);
  }),

  connectWebhook: protectedProcedure
    .input(
      z.object({
        webhookUrl: z.string().trim().min(1).max(500),
        channelName: z.string().trim().min(1).max(80),
        teamName: z.string().trim().max(120).optional(),
        enabledEvents: z.array(eventTypeEnum).default([]),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const urlCheck = validateSlackWebhookUrl(input.webhookUrl);
      if (!urlCheck.ok) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: urlCheck.error,
        });
      }

      let encryptedCredentials: string;
      try {
        const secret = getSlackEncryptionSecret();
        encryptedCredentials = encryptSlackCredentials(
          { authMode: "webhook", webhookUrl: urlCheck.url },
          secret
        );
      } catch (error) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: sanitizeErrorForLog(error),
        });
      }

      const normalizedChannel = input.channelName.startsWith("#")
        ? input.channelName
        : `#${input.channelName}`;

      const [created] = await db
        .insert(slackIntegrations)
        .values({
          userId: ctx.auth.user.id,
          authMode: "webhook",
          status: "active",
          teamName: input.teamName?.trim() || "Slack Workspace",
          channelName: normalizedChannel,
          maskedDestination: maskSlackWebhookUrl(urlCheck.url),
          encryptedCredentials,
          enabledEvents: normalizeEnabledEvents(input.enabledEvents),
        })
        .returning();

      return sanitizeDestinationRow(created);
    }),

  updateDestination: protectedProcedure
    .input(
      z.object({
        id: z.string().min(1),
        enabledEvents: z.array(eventTypeEnum),
        channelId: z.string().trim().max(40).nullable().optional(),
        channelName: z.string().trim().max(80).nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const [existing] = await db
        .select()
        .from(slackIntegrations)
        .where(
          and(
            eq(slackIntegrations.id, input.id),
            eq(slackIntegrations.userId, ctx.auth.user.id)
          )
        );

      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Slack destination not found.",
        });
      }

      if (existing.status !== "active") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Revoked Slack integrations cannot be modified.",
        });
      }

      const nextFields = computeUpdatedDestinationFields(existing, input);

      try {
        const [updated] = await db
          .update(slackIntegrations)
          .set(nextFields)
          .where(
            and(
              eq(slackIntegrations.id, input.id),
              eq(slackIntegrations.userId, ctx.auth.user.id),
              eq(slackIntegrations.status, "active")
            )
          )
          .returning();

        if (!updated) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Slack destination is no longer active.",
          });
        }

        return sanitizeDestinationRow(updated);
      } catch (error) {
        if (isPostgresUniqueViolation(error)) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Another active Slack OAuth integration already targets this workspace channel.",
          });
        }
        throw error;
      }
    }),

  listOAuthChannels: protectedProcedure
    .input(z.object({ integrationId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const [existing] = await db
        .select()
        .from(slackIntegrations)
        .where(
          and(
            eq(slackIntegrations.id, input.integrationId),
            eq(slackIntegrations.userId, ctx.auth.user.id),
            eq(slackIntegrations.status, "active")
          )
        );

      return listSlackOAuthChannelsWithDeps({
        integration: (existing as SlackIntegrationRow | undefined) ?? null,
        getEncryptionSecrets: getSlackEncryptionSecrets,
      });
    }),

  revokeDestination: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const revoked = await revokeSlackDestinationWithDeps(
        {
          findActiveIntegration: async (id, userId) => {
            const [row] = await db
              .select()
              .from(slackIntegrations)
              .where(
                and(
                  eq(slackIntegrations.id, id),
                  eq(slackIntegrations.userId, userId),
                  eq(slackIntegrations.status, "active")
                )
              );
            return (row as SlackIntegrationRow | undefined) ?? null;
          },
          markIntegrationRevoked: async (id, userId, now) => {
            const [row] = await db
              .update(slackIntegrations)
              .set({
                status: "revoked",
                revokedAt: now,
                enabledEvents: [],
                encryptedCredentials: "",
                updatedAt: now,
              })
              .where(
                and(
                  eq(slackIntegrations.id, id),
                  eq(slackIntegrations.userId, userId),
                  eq(slackIntegrations.status, "active")
                )
              )
              .returning();
            return (row as SlackIntegrationRow | undefined) ?? null;
          },
          markPendingDeliveriesSkipped: async (integrationId, userId, now) => {
            await db
              .update(slackNotificationDeliveries)
              .set({
                status: "skipped",
                errorMessage: "Slack integration revoked before delivery.",
                updatedAt: now,
              })
              .where(
                and(
                  eq(slackNotificationDeliveries.integrationId, integrationId),
                  eq(slackNotificationDeliveries.userId, userId),
                  eq(slackNotificationDeliveries.status, "pending")
                )
              );
          },
          revokeAndSkipAtomically: revokeSlackIntegrationTx,
          hasOtherActiveOAuthToken: async ({
            userId,
            teamId,
            excludeIntegrationId,
            botToken,
          }) => {
            const others = await db
              .select({
                id: slackIntegrations.id,
                teamId: slackIntegrations.teamId,
                encryptedCredentials: slackIntegrations.encryptedCredentials,
              })
              .from(slackIntegrations)
              .where(
                and(
                  eq(slackIntegrations.userId, userId),
                  eq(slackIntegrations.authMode, "oauth"),
                  eq(slackIntegrations.status, "active"),
                  ne(slackIntegrations.id, excludeIntegrationId)
                )
              );

            if (others.length === 0) {
              return false;
            }
            if (teamId && others.some((row) => row.teamId === teamId)) {
              return true;
            }
            const secrets = getSlackEncryptionSecrets();
            for (const row of others) {
              if (!row.encryptedCredentials) continue;
              try {
                const creds = decryptSlackCredentialsWithKeys(
                  row.encryptedCredentials,
                  secrets
                );
                if (creds.authMode === "oauth" && creds.botToken === botToken) {
                  return true;
                }
              } catch {
                // Ignore rows encrypted with an unavailable key.
              }
            }
            return false;
          },
          getEncryptionSecrets: getSlackEncryptionSecrets,
        },
        { id: input.id, userId: ctx.auth.user.id }
      );

      return sanitizeDestinationRow(
        revoked as typeof slackIntegrations.$inferSelect
      );
    }),

  listDeliveries: protectedProcedure
    .input(
      z
        .object({
          integrationId: z.string().min(1).optional(),
        })
        .default({})
    )
    .query(async ({ ctx, input }) => {
      const rows = await db
        .select()
        .from(slackNotificationDeliveries)
        .where(
          and(
            eq(slackNotificationDeliveries.userId, ctx.auth.user.id),
            input.integrationId
              ? eq(
                  slackNotificationDeliveries.integrationId,
                  input.integrationId
                )
              : undefined
          )
        )
        .orderBy(desc(slackNotificationDeliveries.createdAt))
        .limit(50);

      return rows.map(sanitizeDeliveryRow);
    }),

  retryDelivery: protectedProcedure
    .input(z.object({ deliveryId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      let secrets: string[];
      try {
        secrets = getSlackEncryptionSecrets();
      } catch (error) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: sanitizeErrorForLog(error),
        });
      }

      const store = createDrizzleSlackDeliveryStore();
      const result = await retrySlackDeliveryById({
        store,
        deliveryId: input.deliveryId,
        userId: ctx.auth.user.id,
        encryptionSecret: secrets,
      });

      if (result.outcome === "unauthorized") {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Delivery record not found.",
        });
      }

      if (result.outcome === "revoked") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "This Slack integration has been revoked and cannot retry deliveries.",
        });
      }

      if (result.outcome === "conflict") {
        throw new TRPCError({
          code: "CONFLICT",
          message: "A retry for this delivery is already in progress.",
        });
      }

      if (result.outcome === "failed") {
        throw new TRPCError({
          code: "BAD_GATEWAY",
          message: result.errorMessage || "Slack delivery retry failed.",
        });
      }

      return { status: result.outcome };
    }),

  getPayloadPreviews: protectedProcedure.query(() => {
    return SLACK_NOTIFICATION_EVENTS.map((eventType) =>
      buildSlackNotificationPreview(eventType)
    );
  }),
});
