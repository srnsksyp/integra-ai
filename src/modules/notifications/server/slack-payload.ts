import {
  SLACK_EVENT_METADATA,
  type SlackDispatchEventInput,
  type SlackNotificationEventType,
} from "../types";
import { buildSafeMeetingUrl } from "./slack-validation";

const MAX_MEETING_NAME_CHARS = 120;
const MAX_SUMMARY_PREVIEW_CHARS = 320;
const MAX_TASK_TITLE_CHARS = 140;
const MAX_TASKS_IN_MESSAGE = 5;
const MAX_ERROR_MESSAGE_CHARS = 300;
export const MAX_SECTION_MRKDWN_CHARS = 3000;

const SENSITIVE_PATTERNS: Array<[RegExp, string]> = [
  [/https:\/\/hooks\.slack(?:-gov)?\.com\/services\/\S+/gi, "[redacted-webhook-url]"],
  [/\bxox[bpoas]-[A-Za-z0-9-]{8,}\b/g, "[redacted-slack-token]"],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted-api-key]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]"],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted-email]"],
];

export interface SlackBlockText {
  type: "plain_text" | "mrkdwn";
  text: string;
}

export type SlackBlock =
  | {
      type: "header";
      text: { type: "plain_text"; text: string };
    }
  | {
      type: "section";
      text: SlackBlockText;
    }
  | {
      type: "context";
      elements: SlackBlockText[];
    };

export interface BuiltSlackPayload {
  channel?: string;
  text: string;
  blocks: SlackBlock[];
  sanitizedPreview: {
    eventType: SlackNotificationEventType;
    headline: string;
    meetingId: string;
    meetingName: string;
    meetingUrl: string | null;
    summaryPreview: string | null;
    taskTitles: string[];
    transcriptIncluded: false;
  };
}

/**
 * Escapes Slack mrkdwn control characters so user-provided strings cannot inject
 * spoofed hyperlinks (`<url|label>`) or channel mentions (`<!channel>`).
 */
export function escapeSlackMrkdwn(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Redacts webhook URLs, Slack/API tokens, Bearer headers, and email addresses
 * from strings before sending to Slack or storing in delivery logs.
 */
export function redactSensitiveText(value: string): string {
  let sanitized = value;
  for (const [pattern, replacement] of SENSITIVE_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized.replace(/\s+/g, " ").trim();
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function sanitizeField(value: string, maxChars: number): string {
  return escapeSlackMrkdwn(truncateText(redactSensitiveText(value), maxChars));
}

/**
 * Removes complete fenced code blocks and any trailing unclosed fenced code
 * block so truncation can never expose partial fenced transcript/code content.
 */
export function stripFencedCodeBlocks(value: string): string {
  return value.replace(/```[\s\S]*?```/g, "").replace(/```[\s\S]*$/g, "");
}

/**
 * Strips fenced blocks and markdown headings, redacts sensitive values, and
 * truncates to `MAX_SUMMARY_PREVIEW_CHARS` without mrkdwn escaping (so stored
 * retry context can be escaped cleanly once when rendering Slack blocks).
 */
export function prepareSummaryExcerptUnescaped(
  summary: string | null | undefined
): string | null {
  if (!summary) return null;
  const withoutFences = stripFencedCodeBlocks(summary);
  const withoutHeadings = withoutFences.replace(/^#{1,6}\s+/gm, "").trim();
  const redacted = redactSensitiveText(withoutHeadings);
  if (!redacted) return null;
  return truncateText(redacted, MAX_SUMMARY_PREVIEW_CHARS);
}

function sanitizeSummaryExcerpt(summary: string | null | undefined): string | null {
  const prepared = prepareSummaryExcerptUnescaped(summary);
  if (!prepared) return null;
  return escapeSlackMrkdwn(prepared);
}

/**
 * Bounds Slack `section` mrkdwn text after escaping without splitting an XML
 * character entity (`&amp;`, `&lt;`, `&gt;`), while preserving the trailing
 * meeting link line when present.
 */
export function boundEscapedSectionText(
  lines: readonly string[],
  linkLine: string | null,
  maxChars: number = MAX_SECTION_MRKDWN_CHARS
): string {
  const body = lines.join("\n");
  const full = linkLine ? (body ? `${body}\n${linkLine}` : linkLine) : body;
  if (full.length <= maxChars) {
    return full;
  }

  const suffix = linkLine ? `\n${linkLine}` : "";
  if (suffix.length >= maxChars) {
    return linkLine ? linkLine.slice(0, maxChars) : "";
  }

  const budget = Math.max(0, maxChars - suffix.length - 1);
  let cut = body.slice(0, budget);
  // Avoid cutting inside an escaped entity (`&amp;`, `&lt;`, `&gt;`) or a
  // `<url|label>` link token.
  const lastAmp = cut.lastIndexOf("&");
  if (lastAmp !== -1 && !cut.slice(lastAmp).includes(";")) {
    cut = cut.slice(0, lastAmp);
  }
  const lastOpenAngle = cut.lastIndexOf("<");
  if (lastOpenAngle !== -1 && !cut.slice(lastOpenAngle).includes(">")) {
    cut = cut.slice(0, lastOpenAngle);
  }
  const boundedBody = `${cut.trimEnd()}…`;
  return `${boundedBody}${suffix}`;
}

function formatDurationMinutes(durationSeconds: number | null | undefined): string | null {
  if (
    typeof durationSeconds !== "number" ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0
  ) {
    return null;
  }
  const minutes = Math.max(1, Math.round(durationSeconds / 60));
  return `${minutes} min`;
}

function formatIsoTimestamp(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/**
 * Builds a sanitized Slack notification payload for a meeting lifecycle event.
 * Transcript content and recording/transcript URLs are explicitly omitted.
 */
export function buildSlackNotificationPayload(
  event: SlackDispatchEventInput,
  options?: { appUrl?: string | null; channelId?: string | null }
): BuiltSlackPayload {
  const safeName = sanitizeField(
    event.meetingName || "Untitled meeting",
    MAX_MEETING_NAME_CHARS
  );
  const safeUrl = buildSafeMeetingUrl(event.meetingId, options?.appUrl);
  const linkLine = safeUrl ? `<${safeUrl}|Open meeting in Integra AI>` : null;

  let headline = "";
  const bodyLines: string[] = [];
  let summaryPreview: string | null = null;
  const sanitizedTaskTitles: string[] = [];

  switch (event.eventType) {
    case "meeting.created": {
      headline = `Meeting scheduled: ${safeName}`;
      bodyLines.push(`*Meeting created:* ${safeName}`);
      const scheduled = formatIsoTimestamp(event.scheduledAt);
      if (scheduled) {
        bodyLines.push(`*Scheduled:* ${escapeSlackMrkdwn(scheduled)}`);
      }
      break;
    }
    case "meeting.cancelled": {
      headline = `Meeting cancelled: ${safeName}`;
      bodyLines.push(`*Meeting cancelled:* ${safeName}`);
      bodyLines.push("This upcoming meeting was cancelled.");
      break;
    }
    case "meeting.completed": {
      headline = `Meeting completed: ${safeName}`;
      bodyLines.push(`*Meeting completed:* ${safeName}`);
      const duration = formatDurationMinutes(event.durationSeconds);
      if (duration) {
        bodyLines.push(`*Duration:* ${escapeSlackMrkdwn(duration)}`);
      }
      summaryPreview = sanitizeSummaryExcerpt(event.summaryPreview);
      if (summaryPreview) {
        bodyLines.push(`*Summary preview:* ${summaryPreview}`);
      }
      break;
    }
    case "meeting.follow_up_tasks_generated": {
      const tasks = (event.followUpTasks ?? []).slice(0, MAX_TASKS_IN_MESSAGE);
      const totalCount = Math.max(
        event.followUpTaskCount ?? tasks.length,
        tasks.length
      );
      headline = `Follow-up tasks generated (${totalCount}): ${safeName}`;
      bodyLines.push(
        `*${totalCount} follow-up ${totalCount === 1 ? "task" : "tasks"} generated* for *${safeName}*`
      );
      for (const task of tasks) {
        const cleanTitle = sanitizeField(task.title, MAX_TASK_TITLE_CHARS);
        sanitizedTaskTitles.push(cleanTitle);
        bodyLines.push(`• [${escapeSlackMrkdwn(task.priority)}] ${cleanTitle}`);
      }
      if (totalCount > tasks.length) {
        bodyLines.push(`_…and ${totalCount - tasks.length} more in Integra AI_`);
      }
      break;
    }
  }

  const sectionText = boundEscapedSectionText(bodyLines, linkLine);

  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: truncateText(redactSensitiveText(SLACK_EVENT_METADATA[event.eventType].label), 150),
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: sectionText,
      },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: "Integra AI notification · Transcript content omitted",
        },
      ],
    },
  ];

  const payload: BuiltSlackPayload = {
    text: truncateText(redactSensitiveText(headline), 300),
    blocks,
    sanitizedPreview: {
      eventType: event.eventType,
      headline: truncateText(redactSensitiveText(headline), 300),
      meetingId: event.meetingId,
      meetingName: safeName,
      meetingUrl: safeUrl,
      summaryPreview,
      taskTitles: sanitizedTaskTitles,
      transcriptIncluded: false,
    },
  };

  if (options?.channelId) {
    payload.channel = options.channelId;
  }

  return payload;
}

/**
 * Generates a realistic payload preview for the settings UI without requiring
 * live meeting data.
 */
export function buildSlackNotificationPreview(
  eventType: SlackNotificationEventType,
  appUrl?: string | null
): BuiltSlackPayload {
  const sampleBase = {
    userId: "preview-user",
    meetingId: "mtg_example_123",
    meetingName: "Q1 Roadmap & Engineering Sync",
  };

  switch (eventType) {
    case "meeting.created":
      return buildSlackNotificationPayload(
        {
          ...sampleBase,
          eventType,
          scheduledAt: "2026-01-15T15:00:00.000Z",
        },
        { appUrl }
      );
    case "meeting.cancelled":
      return buildSlackNotificationPayload(
        {
          ...sampleBase,
          eventType,
        },
        { appUrl }
      );
    case "meeting.completed":
      return buildSlackNotificationPayload(
        {
          ...sampleBase,
          eventType,
          durationSeconds: 1800,
          summaryPreview:
            "Reviewed Q1 milestones, confirmed API release timeline, and aligned on testing ownership.",
        },
        { appUrl }
      );
    case "meeting.follow_up_tasks_generated":
      return buildSlackNotificationPayload(
        {
          ...sampleBase,
          eventType,
          followUpTaskCount: 2,
          followUpTasks: [
            { title: "Publish Q1 release checklist", priority: "high" },
            { title: "Schedule architecture review", priority: "medium" },
          ],
        },
        { appUrl }
      );
  }
}

export function sanitizeErrorForLog(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Unknown delivery error";
  return truncateText(redactSensitiveText(raw), MAX_ERROR_MESSAGE_CHARS);
}

/**
 * Strips any unexpected fields and redacts sensitive tokens before persisting
 * event metadata for manual or automatic retries.
 */
export function sanitizeEventContext(
  event: SlackDispatchEventInput
): Record<string, unknown> {
  return {
    eventType: event.eventType,
    userId: event.userId,
    meetingId: event.meetingId,
    meetingName: truncateText(
      redactSensitiveText(event.meetingName || "Untitled meeting"),
      MAX_MEETING_NAME_CHARS
    ),
    lifecycleKey: event.lifecycleKey ?? null,
    scheduledAt: event.scheduledAt ?? null,
    durationSeconds:
      typeof event.durationSeconds === "number" &&
      Number.isFinite(event.durationSeconds)
        ? event.durationSeconds
        : null,
    summaryPreview: prepareSummaryExcerptUnescaped(event.summaryPreview),
    followUpTasks: (event.followUpTasks ?? [])
      .slice(0, MAX_TASKS_IN_MESSAGE)
      .map((task) => ({
        title: truncateText(
          redactSensitiveText(task.title),
          MAX_TASK_TITLE_CHARS
        ),
        priority: task.priority,
      })),
    followUpTaskCount:
      typeof event.followUpTaskCount === "number"
        ? event.followUpTaskCount
        : event.followUpTasks?.length ?? 0,
  };
}
