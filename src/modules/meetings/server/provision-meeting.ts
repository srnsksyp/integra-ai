import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { agents, meetings } from "@/db/schema";
import { streamVideo } from "@/lib/stream-video";
import { generateAvatarUri } from "@/lib/avatar";
import {
  buildMeetingWebhookIdempotencyKey,
  emitMeetingWebhookEvent,
} from "@/modules/webhooks/server/emit";

export interface ProvisionMeetingInput {
  id: string;
  userId: string;
  workspaceId: string;
  agentId: string;
  name: string;
  agenda?: string | null;
  scheduledAt?: Date | null;
  seriesId?: string | null;
  occurrenceKey?: string | null;
  originalOccurrenceKey?: string | null;
}

/** Retires only the Stream call whose deterministic ID belongs to a meeting row. */
export async function retireMeetingCall(meetingId: string) {
  await streamVideo.video.call("default", meetingId).delete();
}

export async function provisionMeeting(input: ProvisionMeetingInput) {
  const { current, agent } = await db.transaction(async (tx) => {
    const [existingAgent] = await tx
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.userId, input.userId), eq(agents.workspaceId, input.workspaceId)));
    if (!existingAgent) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
    }
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${input.id}))`);
    const [inserted] = await tx
      .insert(meetings)
      .values({
        id: input.id,
        name: input.name,
        agenda: input.agenda ?? null,
        userId: input.userId,
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        scheduledAt: input.scheduledAt ?? null,
        seriesId: input.seriesId ?? null,
        occurrenceKey: input.occurrenceKey ?? null,
        originalOccurrenceKey:
          input.originalOccurrenceKey ?? input.occurrenceKey ?? null,
        provisioningStatus: "provisioning",
      })
      .onConflictDoNothing({ target: meetings.id })
      .returning();
    const row =
      inserted ??
      (await tx.select().from(meetings).where(and(eq(meetings.id, input.id), eq(meetings.workspaceId, input.workspaceId))))[0];
    if (!row) {
      throw new Error("Meeting provisioning did not persist");
    }
    return { current: row, agent: existingAgent };
  });

  let meeting = current;

  if (!meeting.streamProvisioned) {
    const call = streamVideo.video.call("default", meeting.id);
    let callCreated = false;
    try {
      await call.create({
        data: {
          created_by_id: meeting.userId,
          custom: { meetingId: meeting.id, meetingName: meeting.name },
          settings_override: {
            transcription: {
              language: "en",
              mode: "auto-on",
              closed_caption_mode: "auto-on",
            },
            recording: { mode: "auto-on", quality: "1080p" },
          },
        },
      });
      callCreated = true;
      await streamVideo.upsertUsers([
        {
          id: agent.id,
          name: agent.name,
          role: "user",
          image: generateAvatarUri({
            seed: agent.name,
            variant: "botttsNeutral",
          }),
        },
      ]);
      const [updated] = await db
        .update(meetings)
        .set({
          streamProvisioned: true,
          provisioningStatus: "provisioning",
          updatedAt: new Date(),
        })
        .where(eq(meetings.id, meeting.id))
        .returning();
      if (updated) meeting = updated;
    } catch (error) {
      if (callCreated) {
        try {
          await call.delete();
        } catch (cleanupError) {
          console.error("Failed to clean up Stream call", {
            meetingId: meeting.id,
            cleanupError,
          });
        }
      }
      await db
        .update(meetings)
        .set({ provisioningStatus: "failed", updatedAt: new Date() })
        .where(eq(meetings.id, meeting.id));
      throw error;
    }
  }

  if (!meeting.webhookProvisioned) {
    try {
      await emitMeetingWebhookEvent({
        eventType: "meeting.created",
        meeting,
        idempotencyKey: buildMeetingWebhookIdempotencyKey({
          eventType: "meeting.created",
          meeting,
        }),
      });
      const [ready] = await db
        .update(meetings)
        .set({
          webhookProvisioned: true,
          provisioningStatus: "ready",
          updatedAt: new Date(),
        })
        .where(eq(meetings.id, meeting.id))
        .returning();
      if (ready) meeting = ready;
    } catch (error) {
      await db
        .update(meetings)
        .set({ provisioningStatus: "failed", updatedAt: new Date() })
        .where(eq(meetings.id, meeting.id));
      throw error;
    }
  }

  return meeting;
}
