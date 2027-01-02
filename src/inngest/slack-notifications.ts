import { and, eq } from "drizzle-orm";
import { NonRetriableError } from "inngest";

import { db } from "@/db";
import { slackIntegrations } from "@/db/schema";
import { inngest } from "@/inngest/client";
import { getSlackEncryptionSecrets } from "@/modules/notifications/server/slack-crypto";
import {
  createDrizzleSlackDeliveryStore,
  enqueueSlackDeliveryEvents,
  hydrateSlackDispatchEventFromDb,
} from "@/modules/notifications/server/slack-dispatch";
import {
  dispatchSlackDeliveryById,
  dispatchSlackToDestination,
  recoverStaleSlackDeliveries,
  type SlackDestinationRecord,
  type SlackDeliveryStore,
} from "@/modules/notifications/server/slack-dispatch-core";
import type {
  SlackDeliverDestinationEventData,
  SlackInngestEventData,
} from "@/modules/notifications/types";

export interface StepRunnerLike {
  run<T>(id: string, fn: () => Promise<T>): Promise<unknown>;
}

/**
 * Pure handler for `notifications/slack.dispatch` that schedules/executes
 * all active subscribed destinations via `Promise.allSettled` so a retryable
 * failure on one destination never prevents healthy sibling destinations from
 * running or recording their deliveries.
 */
export async function runSlackDispatchDestinations(options: {
  destinationIds: readonly string[];
  eventRef: SlackInngestEventData;
  attempt: number;
  step: StepRunnerLike;
  store: SlackDeliveryStore;
  encryptionSecrets: string | readonly string[];
  hydrateEvent: (
    event: SlackInngestEventData
  ) => Promise<Awaited<ReturnType<typeof hydrateSlackDispatchEventFromDb>>>;
}): Promise<{
  results: Array<{ integrationId: string; outcome: string }>;
  retryableFailures: string[];
}> {
  const settled = await Promise.allSettled(
    options.destinationIds.map(async (integrationId) => {
      const outcome = (await options.step.run(
        `deliver-slack-${integrationId}`,
        async () => {
          const destination = (await options.store.getDestinationById(
            integrationId
          )) as SlackDestinationRecord | null;
          if (!destination || destination.status !== "active") {
            return { outcome: "revoked", retryable: false };
          }

          // Hydrate meeting and task context server-side inside the delivery
          // step so unredacted meeting titles, summaries, and tasks are never
          // recorded in Inngest event history or step outputs.
          const hydratedEvent = await options.hydrateEvent(options.eventRef);
          if (!hydratedEvent) {
            return { outcome: "skipped_missing_meeting", retryable: false };
          }

          const result = await dispatchSlackToDestination({
            store: options.store,
            destination,
            event: hydratedEvent,
            encryptionSecret: options.encryptionSecrets,
            allowRetryOnExistingFailure: options.attempt > 0,
          });

          if (result.outcome === "failed" && result.retryable) {
            throw new Error(
              result.errorMessage ?? "Transient Slack delivery failure"
            );
          }

          return {
            outcome: result.outcome,
            retryable: result.retryable,
          };
        }
      )) as { outcome: string; retryable: boolean };

      return { integrationId, outcome: outcome.outcome };
    })
  );

  const results: Array<{ integrationId: string; outcome: string }> = [];
  const retryableFailures: string[] = [];

  settled.forEach((entry, index) => {
    const integrationId = options.destinationIds[index];
    if (entry.status === "fulfilled") {
      results.push(entry.value);
    } else {
      const reason =
        entry.reason instanceof Error
          ? entry.reason.message
          : "Transient Slack delivery failure";
      results.push({ integrationId, outcome: "retryable_error" });
      retryableFailures.push(`${integrationId}: ${reason}`);
    }
  });

  return { results, retryableFailures };
}

export const slackDeliverDestination = inngest.createFunction(
  {
    id: "notifications/slack-deliver",
    retries: 3,
  },
  { event: "notifications/slack.deliver" },
  async ({ event }) => {
    const data = event.data as SlackDeliverDestinationEventData;
    if (!data?.deliveryId || !data?.userId) {
      throw new NonRetriableError("Missing Slack deliveryId or userId");
    }

    const store = createDrizzleSlackDeliveryStore();
    const encryptionSecrets = getSlackEncryptionSecrets();

    const result = await dispatchSlackDeliveryById({
      store,
      deliveryId: data.deliveryId,
      userId: data.userId,
      encryptionSecret: encryptionSecrets,
    });

    if (result.outcome === "failed" && result.retryable) {
      throw new Error(
        result.errorMessage ?? "Transient Slack delivery failure"
      );
    }

    return {
      deliveryId: data.deliveryId,
      outcome: result.outcome,
      httpStatus: result.httpStatus ?? null,
    };
  }
);

export const slackNotificationDispatch = inngest.createFunction(
  {
    id: "notifications/slack-dispatch",
    retries: 3,
  },
  { event: "notifications/slack.dispatch" },
  async ({ event, step, attempt }) => {
    const eventRef = event.data as SlackInngestEventData;
    const store = createDrizzleSlackDeliveryStore();
    const encryptionSecrets = getSlackEncryptionSecrets();

    const destinations = await step.run(
      "load-slack-destinations",
      async () => {
        const rows = await db
          .select({
            id: slackIntegrations.id,
            enabledEvents: slackIntegrations.enabledEvents,
          })
          .from(slackIntegrations)
          .where(
            and(
              eq(slackIntegrations.userId, eventRef.userId),
              eq(slackIntegrations.status, "active")
            )
          );

        return rows
          .filter(
            (row) =>
              Array.isArray(row.enabledEvents) &&
              row.enabledEvents.includes(eventRef.eventType)
          )
          .map((row) => row.id);
      }
    );

    const { results, retryableFailures } =
      await runSlackDispatchDestinations({
        destinationIds: destinations,
        eventRef,
        attempt,
        step,
        store,
        encryptionSecrets,
        hydrateEvent: hydrateSlackDispatchEventFromDb,
      });

    if (retryableFailures.length > 0) {
      throw new Error(
        `Transient Slack delivery failure for ${retryableFailures.length} destination(s)`
      );
    }

    return {
      eventType: eventRef.eventType,
      meetingId: eventRef.meetingId,
      dispatchedCount: results.length,
      results,
    };
  }
);

export const recoverStaleSlack = inngest.createFunction(
  {
    id: "notifications/slack-recover-stale",
  },
  { cron: "*/5 * * * *" },
  async () => {
    return recoverStaleSlackDeliveries({
      store: createDrizzleSlackDeliveryStore(),
      enqueueDeliveryEvents: enqueueSlackDeliveryEvents,
      onError: () => {
        console.error("Failed to recover stale Slack deliveries");
      },
    });
  }
);
