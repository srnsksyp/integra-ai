import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";

import { db } from "@/db";
import {
  meetings,
  meetingTaskSuggestions,
  slackIntegrations,
  slackNotificationDeliveries,
} from "@/db/schema";
import { inngest } from "@/inngest/client";
import type {
  SlackDispatchEventInput,
  SlackInngestEventData,
  SlackNotificationEventType,
} from "../types";
import type { SlackIntegrationRow } from "./slack-destination-service";
import {
  emitSlackLifecycleNotificationDurableWith,
  hydrateSlackDispatchEventWith,
  type SlackDeliveryRecord,
  type SlackDeliveryStore,
  type SlackDestinationRecord,
} from "./slack-dispatch-core";

function integrationAdvisoryLockKey(integrationId: string): string {
  return `slack_integration:${integrationId}`;
}

export async function revokeSlackIntegrationTx(
  id: string,
  userId: string,
  now: Date
): Promise<SlackIntegrationRow | null> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${integrationAdvisoryLockKey(id)}))`
    );

    const [revoked] = await tx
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

    if (!revoked) {
      return null;
    }

    await tx
      .update(slackNotificationDeliveries)
      .set({
        status: "skipped",
        errorMessage: "Slack integration revoked before delivery.",
        updatedAt: now,
      })
      .where(
        and(
          eq(slackNotificationDeliveries.integrationId, revoked.id),
          eq(slackNotificationDeliveries.userId, userId),
          eq(slackNotificationDeliveries.status, "pending")
        )
      );

    return revoked as SlackIntegrationRow;
  });
}

export function createDrizzleSlackDeliveryStore(): SlackDeliveryStore {
  return {
    async getDestinationById(integrationId: string) {
      const [row] = await db
        .select()
        .from(slackIntegrations)
        .where(eq(slackIntegrations.id, integrationId));
      return (row as SlackDestinationRecord | undefined) ?? null;
    },

    async claimDelivery(input) {
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${integrationAdvisoryLockKey(input.integrationId)}))`
        );

        const [integration] = await tx
          .select({
            id: slackIntegrations.id,
            userId: slackIntegrations.userId,
            status: slackIntegrations.status,
            enabledEvents: slackIntegrations.enabledEvents,
          })
          .from(slackIntegrations)
          .where(eq(slackIntegrations.id, input.integrationId));

        if (
          !integration ||
          integration.userId !== input.userId ||
          integration.status !== "active"
        ) {
          return { claimed: false as const, reason: "revoked" as const };
        }

        if (
          !Array.isArray(integration.enabledEvents) ||
          !integration.enabledEvents.includes(input.eventType)
        ) {
          return {
            claimed: false as const,
            reason: "not_subscribed" as const,
          };
        }

        const rows = await tx
          .insert(slackNotificationDeliveries)
          .values({
            integrationId: input.integrationId,
            userId: input.userId,
            meetingId: input.meetingId,
            eventType: input.eventType,
            dedupKey: input.dedupKey,
            status: "pending",
            attemptCount: 0,
            eventContext: input.eventContext,
            payloadPreview: input.payloadPreview,
            lastAttemptAt: new Date(),
          })
          .onConflictDoNothing({
            target: [
              slackNotificationDeliveries.integrationId,
              slackNotificationDeliveries.dedupKey,
            ],
          })
          .returning({ id: slackNotificationDeliveries.id });

        if (rows.length === 0) {
          return { claimed: false as const, reason: "duplicate" as const };
        }
        return { claimed: true as const, deliveryId: rows[0].id };
      });
    },

    async claimDeliveryForSend({ deliveryId, userId, now, staleBefore }) {
      return db.transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(slackNotificationDeliveries)
          .where(
            and(
              eq(slackNotificationDeliveries.id, deliveryId),
              eq(slackNotificationDeliveries.userId, userId)
            )
          );

        if (!existing) {
          return { outcome: "not_found" as const };
        }

        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${integrationAdvisoryLockKey(existing.integrationId)}))`
        );

        const [destination] = await tx
          .select()
          .from(slackIntegrations)
          .where(eq(slackIntegrations.id, existing.integrationId));

        if (
          !destination ||
          destination.userId !== userId ||
          destination.status !== "active"
        ) {
          if (existing.status === "pending" || existing.status === "failed") {
            await tx
              .update(slackNotificationDeliveries)
              .set({
                status: "skipped",
                errorMessage: "Slack integration revoked before delivery.",
                updatedAt: now,
              })
              .where(eq(slackNotificationDeliveries.id, existing.id));
          }
          return { outcome: "revoked" as const };
        }

        const [claimed] = await tx
          .update(slackNotificationDeliveries)
          .set({
            status: "processing",
            lastAttemptAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(slackNotificationDeliveries.id, deliveryId),
              eq(slackNotificationDeliveries.userId, userId),
              or(
                eq(slackNotificationDeliveries.status, "pending"),
                and(
                  eq(slackNotificationDeliveries.status, "processing"),
                  or(
                    isNull(slackNotificationDeliveries.lastAttemptAt),
                    lte(slackNotificationDeliveries.lastAttemptAt, staleBefore)
                  )
                )
              )
            )
          )
          .returning();

        if (!claimed) {
          const [latest] = await tx
            .select({ status: slackNotificationDeliveries.status })
            .from(slackNotificationDeliveries)
            .where(eq(slackNotificationDeliveries.id, deliveryId));
          if (latest?.status === "sent") {
            return { outcome: "duplicate" as const };
          }
          if (latest?.status === "skipped") {
            return { outcome: "revoked" as const };
          }
          return { outcome: "conflict" as const };
        }

        return {
          outcome: "claimed" as const,
          delivery: claimed as SlackDeliveryRecord,
          destination: destination as SlackDestinationRecord,
        };
      });
    },

    async claimDeliveryForRetry({ deliveryId, userId, now, staleBefore }) {
      return db.transaction(async (tx) => {
        const [existing] = await tx
          .select({
            id: slackNotificationDeliveries.id,
            integrationId: slackNotificationDeliveries.integrationId,
          })
          .from(slackNotificationDeliveries)
          .where(
            and(
              eq(slackNotificationDeliveries.id, deliveryId),
              eq(slackNotificationDeliveries.userId, userId)
            )
          );

        if (!existing) {
          return null;
        }

        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${integrationAdvisoryLockKey(existing.integrationId)}))`
        );

        const [destination] = await tx
          .select({
            id: slackIntegrations.id,
            userId: slackIntegrations.userId,
            status: slackIntegrations.status,
          })
          .from(slackIntegrations)
          .where(eq(slackIntegrations.id, existing.integrationId));

        if (
          !destination ||
          destination.userId !== userId ||
          destination.status !== "active"
        ) {
          await tx
            .update(slackNotificationDeliveries)
            .set({
              status: "skipped",
              errorMessage: "Slack integration was revoked; retry cancelled.",
              updatedAt: now,
            })
            .where(
              and(
                eq(slackNotificationDeliveries.id, deliveryId),
                eq(slackNotificationDeliveries.userId, userId),
                inArray(slackNotificationDeliveries.status, [
                  "pending",
                  "failed",
                ])
              )
            );
          return null;
        }

        const retryCondition = staleBefore
          ? or(
              eq(slackNotificationDeliveries.status, "failed"),
              and(
                eq(slackNotificationDeliveries.status, "processing"),
                or(
                  isNull(slackNotificationDeliveries.lastAttemptAt),
                  lte(slackNotificationDeliveries.lastAttemptAt, staleBefore)
                )
              )
            )
          : eq(slackNotificationDeliveries.status, "failed");

        const [row] = await tx
          .update(slackNotificationDeliveries)
          .set({
            status: "processing",
            lastAttemptAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(slackNotificationDeliveries.id, deliveryId),
              eq(slackNotificationDeliveries.userId, userId),
              retryCondition
            )
          )
          .returning();

        return (row as SlackDeliveryRecord | undefined) ?? null;
      });
    },

    async getDeliveryById(deliveryId: string, userId: string) {
      const [row] = await db
        .select()
        .from(slackNotificationDeliveries)
        .where(
          and(
            eq(slackNotificationDeliveries.id, deliveryId),
            eq(slackNotificationDeliveries.userId, userId)
          )
        );
      return (row as SlackDeliveryRecord | undefined) ?? null;
    },

    async getDeliveryByDedupKey(integrationId: string, dedupKey: string) {
      const [row] = await db
        .select()
        .from(slackNotificationDeliveries)
        .where(
          and(
            eq(slackNotificationDeliveries.integrationId, integrationId),
            eq(slackNotificationDeliveries.dedupKey, dedupKey)
          )
        );
      return (row as SlackDeliveryRecord | undefined) ?? null;
    },

    async markDeliverySent({ deliveryId, attemptCount, httpStatus, now }) {
      await db
        .update(slackNotificationDeliveries)
        .set({
          status: "sent",
          attemptCount,
          httpStatus,
          errorMessage: null,
          lastAttemptAt: now,
          sentAt: now,
          updatedAt: now,
        })
        .where(eq(slackNotificationDeliveries.id, deliveryId));
    },

    async markDeliveryFailed({
      deliveryId,
      attemptCount,
      httpStatus,
      errorMessage,
      now,
    }) {
      await db
        .update(slackNotificationDeliveries)
        .set({
          status: "failed",
          attemptCount,
          httpStatus,
          errorMessage,
          lastAttemptAt: now,
          updatedAt: now,
        })
        .where(eq(slackNotificationDeliveries.id, deliveryId));
    },

    async markDeliverySkipped({ deliveryId, errorMessage, now }) {
      await db
        .update(slackNotificationDeliveries)
        .set({
          status: "skipped",
          errorMessage,
          updatedAt: now,
        })
        .where(eq(slackNotificationDeliveries.id, deliveryId));
    },

    async markEnqueueFailed(deliveryIds, errorMessage, now) {
      if (deliveryIds.length === 0) return;

      await db
        .update(slackNotificationDeliveries)
        .set({
          status: "failed",
          errorMessage,
          updatedAt: now,
        })
        .where(
          and(
            inArray(slackNotificationDeliveries.id, [...deliveryIds]),
            eq(slackNotificationDeliveries.status, "pending")
          )
        );
    },

    async findStaleRecoverableDeliveries({
      processingStaleBefore,
      pendingStaleBefore,
      limit = 50,
    }) {
      const rows = await db
        .select()
        .from(slackNotificationDeliveries)
        .where(
          or(
            and(
              eq(slackNotificationDeliveries.status, "processing"),
              or(
                and(
                  isNull(slackNotificationDeliveries.lastAttemptAt),
                  lte(slackNotificationDeliveries.updatedAt, processingStaleBefore)
                ),
                lte(
                  slackNotificationDeliveries.lastAttemptAt,
                  processingStaleBefore
                )
              )
            ),
            and(
              eq(slackNotificationDeliveries.status, "pending"),
              eq(slackNotificationDeliveries.attemptCount, 0),
              lte(slackNotificationDeliveries.createdAt, pendingStaleBefore)
            ),
            and(
              eq(slackNotificationDeliveries.status, "failed"),
              eq(slackNotificationDeliveries.attemptCount, 0),
              lte(slackNotificationDeliveries.updatedAt, pendingStaleBefore)
            )
          )
        )
        .limit(limit);

      return rows as SlackDeliveryRecord[];
    },

    async reclaimStaleDelivery({
      deliveryId,
      expectedAttemptCount,
      expectedStatus,
      processingStaleBefore,
      pendingStaleBefore,
      maxAttempts,
      now,
    }) {
      return db.transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(slackNotificationDeliveries)
          .where(eq(slackNotificationDeliveries.id, deliveryId));

        if (
          !existing ||
          existing.status !== expectedStatus ||
          existing.attemptCount !== expectedAttemptCount
        ) {
          return "skipped" as const;
        }

        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${integrationAdvisoryLockKey(existing.integrationId)}))`
        );

        const [destination] = await tx
          .select({ status: slackIntegrations.status })
          .from(slackIntegrations)
          .where(eq(slackIntegrations.id, existing.integrationId));

        if (!destination || destination.status !== "active") {
          await tx
            .update(slackNotificationDeliveries)
            .set({
              status: "skipped",
              errorMessage: "Slack integration revoked before recovery.",
              updatedAt: now,
            })
            .where(
              and(
                eq(slackNotificationDeliveries.id, deliveryId),
                ne(slackNotificationDeliveries.status, "sent")
              )
            );
          return "skipped" as const;
        }

        if (expectedStatus === "processing") {
          const nextAttempt = existing.attemptCount + 1;
          const exhausted = nextAttempt >= maxAttempts;
          const rows = await tx
            .update(slackNotificationDeliveries)
            .set(
              exhausted
                ? {
                    status: "failed",
                    attemptCount: nextAttempt,
                    errorMessage:
                      "Slack delivery exhausted retry budget after worker lease expired.",
                    updatedAt: now,
                  }
                : {
                    status: "pending",
                    attemptCount: nextAttempt,
                    errorMessage:
                      "Recovered after worker processing lease expired.",
                    updatedAt: now,
                  }
            )
            .where(
              and(
                eq(slackNotificationDeliveries.id, deliveryId),
                eq(slackNotificationDeliveries.status, "processing"),
                eq(slackNotificationDeliveries.attemptCount, expectedAttemptCount),
                or(
                  and(
                    isNull(slackNotificationDeliveries.lastAttemptAt),
                    lte(
                      slackNotificationDeliveries.updatedAt,
                      processingStaleBefore
                    )
                  ),
                  lte(
                    slackNotificationDeliveries.lastAttemptAt,
                    processingStaleBefore
                  )
                )
              )
            )
            .returning({ id: slackNotificationDeliveries.id });

          if (rows.length !== 1) return "skipped" as const;
          return exhausted ? ("exhausted" as const) : ("reclaimed" as const);
        }

        if (expectedStatus === "pending" && expectedAttemptCount === 0) {
          const rows = await tx
            .update(slackNotificationDeliveries)
            .set({
              attemptCount: 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(slackNotificationDeliveries.id, deliveryId),
                eq(slackNotificationDeliveries.status, "pending"),
                eq(slackNotificationDeliveries.attemptCount, 0),
                lte(slackNotificationDeliveries.createdAt, pendingStaleBefore)
              )
            )
            .returning({ id: slackNotificationDeliveries.id });
          return rows.length === 1 ? ("reclaimed" as const) : ("skipped" as const);
        }

        if (expectedStatus === "failed" && expectedAttemptCount === 0) {
          const rows = await tx
            .update(slackNotificationDeliveries)
            .set({
              status: "pending",
              attemptCount: 1,
              errorMessage: "Recovered after transient enqueue failure.",
              updatedAt: now,
            })
            .where(
              and(
                eq(slackNotificationDeliveries.id, deliveryId),
                eq(slackNotificationDeliveries.status, "failed"),
                eq(slackNotificationDeliveries.attemptCount, 0),
                lte(slackNotificationDeliveries.updatedAt, pendingStaleBefore)
              )
            )
            .returning({ id: slackNotificationDeliveries.id });
          return rows.length === 1 ? ("reclaimed" as const) : ("skipped" as const);
        }

        return "skipped" as const;
      });
    },
  };
}

/**
 * Loads meeting metadata and follow-up tasks from PostgreSQL at dispatch time
 * so unredacted meeting titles, summaries, and tasks are never stored in
 * Inngest event history.
 */
export async function hydrateSlackDispatchEventFromDb(
  event: SlackInngestEventData
): Promise<SlackDispatchEventInput | null> {
  return hydrateSlackDispatchEventWith(
    {
      async getMeeting(meetingId, userId) {
        const [row] = await db
          .select({
            id: meetings.id,
            name: meetings.name,
            scheduledAt: meetings.scheduledAt,
            startedAt: meetings.startedAt,
            endedAt: meetings.endedAt,
            summary: meetings.summary,
          })
          .from(meetings)
          .where(
            and(eq(meetings.id, meetingId), eq(meetings.userId, userId))
          );
        return row ?? null;
      },
      async getFollowUpTasks(meetingId, userId, lifecycleKey) {
        const condition = and(
          eq(meetingTaskSuggestions.meetingId, meetingId),
          eq(meetingTaskSuggestions.ownerId, userId),
          eq(meetingTaskSuggestions.status, "pending"),
          lifecycleKey
            ? eq(meetingTaskSuggestions.summaryHash, lifecycleKey)
            : undefined
        );
        const [tasks, [totalRow]] = await Promise.all([
          db
            .select({
              title: meetingTaskSuggestions.title,
              priority: meetingTaskSuggestions.priority,
            })
            .from(meetingTaskSuggestions)
            .where(condition)
            .orderBy(desc(meetingTaskSuggestions.createdAt))
            .limit(5),
          db
            .select({ value: count() })
            .from(meetingTaskSuggestions)
            .where(condition),
        ]);
        return {
          tasks,
          totalCount: Number(totalRow?.value ?? tasks.length),
        };
      },
    },
    event
  );
}

export async function findSubscribedSlackDestinationsFromDb(
  userId: string,
  eventType: SlackNotificationEventType
): Promise<SlackDestinationRecord[]> {
  const rows = await db
    .select()
    .from(slackIntegrations)
    .where(
      and(
        eq(slackIntegrations.userId, userId),
        eq(slackIntegrations.status, "active")
      )
    );

  return rows.filter(
    (row) =>
      Array.isArray(row.enabledEvents) && row.enabledEvents.includes(eventType)
  ) as SlackDestinationRecord[];
}

export async function enqueueSlackDeliveryEvents(
  items: Array<{ deliveryId: string; userId: string; recoveryStamp?: number }>
): Promise<void> {
  if (items.length === 0) return;

  await inngest.send(
    items.map((item) => ({
      id: item.recoveryStamp
        ? `slack-deliver:${item.deliveryId}:recover:${item.recoveryStamp}`
        : `slack-deliver:${item.deliveryId}`,
      name: "notifications/slack.deliver" as const,
      data: {
        deliveryId: item.deliveryId,
        userId: item.userId,
      },
    }))
  );
}

/**
 * Durably records pending Slack delivery rows and enqueues independent
 * per-destination Inngest delivery jobs. Any failure to enqueue persists the
 * failure state on the delivery rows (making them manually retryable and
 * eligible for scheduled recovery) while keeping meeting workflows isolated.
 */
export async function emitSlackLifecycleNotification(
  event: SlackInngestEventData,
  sendDeliveryEvents: (
    items: Array<{ deliveryId: string; userId: string }>
  ) => Promise<void> = enqueueSlackDeliveryEvents
): Promise<{ enqueued: boolean }> {
  const store = createDrizzleSlackDeliveryStore();
  const result = await emitSlackLifecycleNotificationDurableWith(
    {
      store,
      findSubscribedDestinations: findSubscribedSlackDestinationsFromDb,
      hydrateEvent: hydrateSlackDispatchEventFromDb,
      enqueueDeliveryEvents: sendDeliveryEvents,
    },
    event
  );
  return { enqueued: result.enqueued };
}
