import { z } from "zod";

import {
  DEFAULT_PAGE,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  MIN_PAGE_SIZE,
} from "@/constants";
import { isReversedDateRange, REVERSED_DATE_RANGE_MESSAGE } from "@/lib/filters";

import { MeetingStatus } from "./types";
import { hasValidIsoCalendarDate } from "./utils/meeting-schedule";

export const MEETING_NAME_MAX_LENGTH = 200;
export const MEETING_NOTE_CONTENT_MAX_LENGTH = 2_000;
export const MEETING_NOTE_TIMESTAMP_MAX_MS = 2_147_483_647;

export const meetingNotesQuerySchema = z.object({
  meetingId: z.string().min(1),
});

export const meetingNoteCreateSchema = z.object({
  meetingId: z.string().min(1),
  timestampMs: z
    .number()
    .int()
    .min(0)
    .max(MEETING_NOTE_TIMESTAMP_MAX_MS)
    .nullable()
    .optional(),
  content: z
    .string()
    .trim()
    .min(1, { message: "Note cannot be empty" })
    .max(MEETING_NOTE_CONTENT_MAX_LENGTH, {
      message: `Note must be ${MEETING_NOTE_CONTENT_MAX_LENGTH.toLocaleString("en-US")} characters or fewer`,
    }),
});

export const meetingNoteUpdateSchema = z.object({
  id: z.string().min(1),
  meetingId: z.string().min(1),
  timestampMs: z
    .number()
    .int()
    .min(0)
    .max(MEETING_NOTE_TIMESTAMP_MAX_MS)
    .nullable()
    .optional(),
  content: z
    .string()
    .trim()
    .min(1, { message: "Note cannot be empty" })
    .max(MEETING_NOTE_CONTENT_MAX_LENGTH, {
      message: `Note must be ${MEETING_NOTE_CONTENT_MAX_LENGTH.toLocaleString("en-US")} characters or fewer`,
    }),
});

export const meetingNoteDeleteSchema = z.object({
  id: z.string().min(1),
  meetingId: z.string().min(1),
});

export const meetingsInsertSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, { message: "Name is required" })
    .max(MEETING_NAME_MAX_LENGTH, {
      message: `Name must be ${MEETING_NAME_MAX_LENGTH.toLocaleString("en-US")} characters or fewer`,
    }),
  agentId: z.string().min(1, { message: "Agent is required" }),
  agenda: z
    .string()
    .trim()
    .max(4_000, { message: "Agenda must be 4,000 characters or fewer" })
    .nullable()
    .optional(),
  scheduledAt: z
    .string()
    .datetime({ offset: true })
    .refine(hasValidIsoCalendarDate, {
      message: "Scheduled time must be a valid date and time",
    })
    .nullable()
    .optional(),
  recurrence: z.enum(["daily", "weekly", "biweekly", "monthly"]).nullable().optional(),
  recurrenceEndsAt: z.string().datetime({ offset: true }).nullable().optional(),
});

export const meetingsUpdateSchema = meetingsInsertSchema.extend({
  id: z.string().min(1, { message: "Id is required" }),
});

export const meetingsGetManySchema = z
  .object({
    page: z.number().int().min(1).default(DEFAULT_PAGE),
    pageSize: z
      .number()
      .int()
      .min(MIN_PAGE_SIZE)
      .max(MAX_PAGE_SIZE)
      .default(DEFAULT_PAGE_SIZE),
    search: z.string().nullish(),
    agentId: z.string().nullish(),
    status: z
      .enum([
        MeetingStatus.Upcoming,
        MeetingStatus.Active,
        MeetingStatus.Completed,
        MeetingStatus.Processing,
        MeetingStatus.Cancelled,
      ])
      .nullish(),
    from: z.union([z.string().datetime(), z.literal("")]).nullish(),
    to: z.union([z.string().datetime(), z.literal("")]).nullish(),
  })
  .refine(({ from, to }) => !isReversedDateRange(from, to), {
    message: REVERSED_DATE_RANGE_MESSAGE,
    path: ["from"],
  });

export const MAX_BULK_MEETING_IDS = 25;

export const bulkCancelMeetingsSchema = z.object({
  ids: z
    .array(z.string().trim().min(1, { message: "Meeting ID cannot be empty" }))
    .min(1, { message: "Select at least one meeting" })
    .max(MAX_BULK_MEETING_IDS, {
      message: `Select at most ${MAX_BULK_MEETING_IDS} meetings per batch`,
    }),
});

export const bulkDeleteMeetingsSchema = z.object({
  ids: z
    .array(z.string().trim().min(1, { message: "Meeting ID cannot be empty" }))
    .min(1, { message: "Select at least one meeting" })
    .max(MAX_BULK_MEETING_IDS, {
      message: `Select at most ${MAX_BULK_MEETING_IDS} meetings per batch`,
    }),
  confirmPermanentDelete: z.literal(true, {
    error: "Permanent meeting deletion requires explicit confirmation.",
  }),
  reason: z.string().trim().max(500).optional(),
});
