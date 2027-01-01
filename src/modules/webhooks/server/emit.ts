import { eq } from "drizzle-orm";

import { db } from "@/db";
import { meetingAccessPolicies } from "@/db/schema";
import { redactPiiText } from "@/lib/pii-redaction";
import {
  resolveEffectiveMediaPolicy,
  type MeetingMediaPolicy,
} from "@/modules/meetings/server/media-access";
import { getPiiRedactionEnabledForUser } from "@/modules/retention/server/pii-redaction-preferences";

import type { WebhookEventType } from "../schemas";
import { publishWebhookEvent } from "./delivery";
import { toPublicMeetingFailureReason } from "./payload";
import {
  drizzleWebhookStore,
  enqueueWebhookDeliveries,
} from "./production-store";

export interface MeetingWebhookSubject {
  id: string;
  userId: string;
  workspaceId?: string;
  name: string;
  status: string;
  agentId: string | null;
  scheduledAt?: Date | string | null;
  startedAt?: Date | string | null;
  endedAt?: Date | string | null;
  updatedAt?: Date | string | null;
  transcriptUrl?: string | null;
  recordingUrl?: string | null;
  summary?: string | null;
}

export interface TaskWebhookSubject {
  id: string;
  meetingId: string;
  ownerId: string;
  title: string;
  description?: string | null;
  status: string;
  priority: string;
  assigneeId?: string | null;
  dueAt?: Date | string | null;
  completedAt?: Date | string | null;
  updatedAt?: Date | string | null;
}

function toIsoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function buildMeetingWebhookIdempotencyKey(params: {
  eventType: Extract<WebhookEventType, `meeting.${string}`>;
  meeting: Pick<MeetingWebhookSubject, "id" | "status" | "updatedAt">;
  qualifier?: string | null;
}): string {
  const qualifier = params.qualifier?.trim();
  if (qualifier) {
    return `${params.eventType}:${params.meeting.id}:${qualifier}`;
  }

  switch (params.eventType) {
    case "meeting.created":
    case "meeting.cancelled":
    case "meeting.deleted":
      return `${params.eventType}:${params.meeting.id}`;
    case "meeting.updated":
    case "meeting.processing": {
      const versionStamp = toIsoString(params.meeting.updatedAt) ?? "v1";
      return `${params.eventType}:${params.meeting.id}:${params.meeting.status}:${versionStamp}`;
    }
    default: {
      const versionStamp = toIsoString(params.meeting.updatedAt) ?? "v1";
      return `${params.eventType}:${params.meeting.id}:${versionStamp}`;
    }
  }
}

export function buildTaskWebhookIdempotencyKey(params: {
  eventType: Extract<WebhookEventType, `task.${string}`>;
  task: Pick<TaskWebhookSubject, "id" | "status" | "completedAt" | "updatedAt">;
  qualifier?: string | null;
}): string {
  const qualifier = params.qualifier?.trim();
  if (qualifier) {
    return `${params.eventType}:${params.task.id}:${qualifier}`;
  }

  switch (params.eventType) {
    case "task.created":
    case "task.deleted":
      return `${params.eventType}:${params.task.id}`;
    case "task.completed": {
      const completedStamp =
        toIsoString(params.task.completedAt) ??
        toIsoString(params.task.updatedAt) ??
        "completed";
      return `${params.eventType}:${params.task.id}:${completedStamp}`;
    }
    case "task.updated": {
      const updatedStamp = toIsoString(params.task.updatedAt) ?? "updated";
      return `${params.eventType}:${params.task.id}:${params.task.status}:${updatedStamp}`;
    }
  }
}

async function loadMeetingMediaPolicy(
  meetingId: string
): Promise<MeetingMediaPolicy> {
  const [policyRow] = await db
    .select({
      allowRecording: meetingAccessPolicies.allowRecording,
      allowTranscript: meetingAccessPolicies.allowTranscript,
      ttlSeconds: meetingAccessPolicies.ttlSeconds,
      policyVersion: meetingAccessPolicies.policyVersion,
      revokedAt: meetingAccessPolicies.revokedAt,
    })
    .from(meetingAccessPolicies)
    .where(eq(meetingAccessPolicies.meetingId, meetingId));

  return resolveEffectiveMediaPolicy(policyRow ?? null);
}

export function applyMediaPolicyToMeetingWebhookData(params: {
  eventType: Extract<WebhookEventType, `meeting.${string}`>;
  meeting: MeetingWebhookSubject;
  policy: MeetingMediaPolicy;
  failureReason?: unknown;
  piiRedactionEnabled?: boolean;
}): Record<string, unknown> {
  const { eventType, meeting, policy } = params;
  const mediaRevoked = policy.revokedAt !== null;
  const recordingAllowed = !mediaRevoked && policy.allowRecording;
  const transcriptAllowed = !mediaRevoked && policy.allowTranscript;

  const hasRecording = Boolean(meeting.recordingUrl);
  const rawRecordingUrl =
    eventType === "meeting.recording_ready" || eventType === "meeting.completed"
      ? (meeting.recordingUrl ?? null)
      : null;

  const hasTranscript = Boolean(meeting.transcriptUrl);
  const rawTranscriptUrl = meeting.transcriptUrl ?? null;
  const summary =
    eventType === "meeting.completed" ? (meeting.summary ?? null) : null;

  return {
    meetingId: meeting.id,
    name: params.piiRedactionEnabled
      ? redactPiiText(meeting.name)
      : meeting.name,
    status: meeting.status,
    agentId: meeting.agentId,
    scheduledAt: toIsoString(meeting.scheduledAt),
    startedAt: toIsoString(meeting.startedAt),
    endedAt: toIsoString(meeting.endedAt),
    hasSummary: Boolean(meeting.summary),
    summary:
      params.piiRedactionEnabled && summary !== null
        ? redactPiiText(summary)
        : summary,
    hasRecording,
    recordingUrl: recordingAllowed ? rawRecordingUrl : null,
    recordingRedacted: hasRecording && !recordingAllowed,
    hasTranscript,
    // Included only when meeting media policy allows transcripts; `buildDeliveredPayload`
    // additionally redacts unless the subscription sets `includeTranscript: true`.
    transcriptUrl: transcriptAllowed ? rawTranscriptUrl : null,
    transcriptRedacted: hasTranscript && !transcriptAllowed,
    failureReason:
      eventType === "meeting.failed"
        ? toPublicMeetingFailureReason(params.failureReason)
        : null,
  };
}

export function applyPiiRedactionToTaskWebhookData(
  task: Pick<TaskWebhookSubject, "title" | "description">,
  enabled: boolean
): { title: string; description: string | null } {
  return {
    title: enabled ? redactPiiText(task.title) : task.title,
    description:
      task.description == null
        ? null
        : enabled
          ? redactPiiText(task.description)
          : task.description,
  };
}

export async function emitMeetingWebhookEvent(params: {
  eventType: Extract<WebhookEventType, `meeting.${string}`>;
  meeting: MeetingWebhookSubject;
  idempotencyKey?: string;
  failureReason?: unknown;
  mediaPolicy?: MeetingMediaPolicy;
}): Promise<void> {
  const { eventType, meeting } = params;
  // Existing webhook subscriptions are personal; do not send organization data to them.
  if (meeting.workspaceId && meeting.workspaceId !== "personal:" + meeting.userId) return;
  const idempotencyKey =
    params.idempotencyKey ??
    buildMeetingWebhookIdempotencyKey({ eventType, meeting });

  try {
    const policy =
      params.mediaPolicy ?? (await loadMeetingMediaPolicy(meeting.id));
    let piiRedactionEnabled = false;
    try {
      piiRedactionEnabled = await getPiiRedactionEnabledForUser(meeting.userId);
    } catch {
      piiRedactionEnabled = true;
      console.error(
        "Could not load PII redaction preference; applying redaction to outbound meeting webhook",
        { eventType, meetingId: meeting.id }
      );
    }
    const data = applyMediaPolicyToMeetingWebhookData({
      eventType,
      meeting,
      policy,
      failureReason: params.failureReason,
      piiRedactionEnabled,
    });

    await publishWebhookEvent(
      {
        store: drizzleWebhookStore,
        enqueueDeliveries: enqueueWebhookDeliveries,
        onEnqueueError: () => {
          console.error("Failed to enqueue outbound meeting webhook deliveries", {
            eventType,
            meetingId: meeting.id,
          });
        },
      },
      {
        userId: meeting.userId,
        eventType,
        resourceType: "meeting",
        resourceId: meeting.id,
        idempotencyKey,
        data,
      }
    );
  } catch {
    console.error("Failed to publish outbound meeting webhook event", {
      eventType,
      meetingId: meeting.id,
    });
  }
}

export async function emitTaskWebhookEvent(params: {
  eventType: Extract<WebhookEventType, `task.${string}`>;
  task: TaskWebhookSubject;
  idempotencyKey?: string;
}): Promise<void> {
  const { eventType, task } = params;
  const idempotencyKey =
    params.idempotencyKey ??
    buildTaskWebhookIdempotencyKey({ eventType, task });

  try {
    let piiRedactionEnabled = false;
    try {
      piiRedactionEnabled = await getPiiRedactionEnabledForUser(task.ownerId);
    } catch {
      piiRedactionEnabled = true;
      console.error(
        "Could not load PII redaction preference; applying redaction to outbound task webhook",
        { eventType, taskId: task.id }
      );
    }
    const redactedTaskFields = applyPiiRedactionToTaskWebhookData(
      task,
      piiRedactionEnabled
    );

    await publishWebhookEvent(
      {
        store: drizzleWebhookStore,
        enqueueDeliveries: enqueueWebhookDeliveries,
        onEnqueueError: () => {
          console.error("Failed to enqueue outbound task webhook deliveries", {
            eventType,
            taskId: task.id,
          });
        },
      },
      {
        userId: task.ownerId,
        eventType,
        resourceType: "task",
        resourceId: task.id,
        idempotencyKey,
        data: {
          taskId: task.id,
          meetingId: task.meetingId,
          title: redactedTaskFields.title,
          description: redactedTaskFields.description,
          status: task.status,
          priority: task.priority,
          assigneeId: task.assigneeId ?? null,
          dueAt: toIsoString(task.dueAt),
          completedAt: toIsoString(task.completedAt),
        },
      }
    );
  } catch {
    console.error("Failed to publish outbound task webhook event", {
      eventType,
      taskId: task.id,
    });
  }
}
