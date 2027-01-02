import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { meetings, meetingTasks, meetingTaskSuggestions, meetingTaskAudit } from "@/db/schema";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";
import { canAssignToSelf, nextCompletion, summaryHash, taskInput, taskPriority, taskStatus } from "./task-logic";
import { extractMeetingTasks } from "./task-extraction";
import {
  buildTaskWebhookIdempotencyKey,
  emitTaskWebhookEvent,
} from "@/modules/webhooks/server/emit";
import { emitSlackLifecycleNotification } from "@/modules/notifications/server/slack-dispatch";

async function ownedMeeting(id: string, actor: string) {
  const [m] = await db.select({ id: meetings.id, name: meetings.name, summary: meetings.summary })
    .from(meetings).where(and(eq(meetings.id, id), eq(meetings.userId, actor)));
  if (!m) throw new TRPCError({ code: "NOT_FOUND" });
  return m;
}
export const meetingTasksRouter = createTRPCRouter({
  list: protectedProcedure.input(z.object({
    meetingId: z.string().optional(), status: taskStatus.optional(),
    priority: taskPriority.optional(), showCompleted: z.boolean().default(false),
  }).default({})).query(async ({ ctx, input }) => {
    const actor = ctx.auth.user.id;
    const rows = await db.select({ task: meetingTasks, meetingName: meetings.name })
      .from(meetingTasks).innerJoin(meetings, eq(meetings.id, meetingTasks.meetingId))
      .where(and(eq(meetingTasks.ownerId, actor), eq(meetings.userId, actor),
        input.meetingId ? eq(meetingTasks.meetingId, input.meetingId) : undefined,
        input.status ? eq(meetingTasks.status, input.status) : undefined,
        input.priority ? eq(meetingTasks.priority, input.priority) : undefined,
        !input.showCompleted && !input.status ? ne(meetingTasks.status, "completed") : undefined
      )).orderBy(desc(meetingTasks.createdAt)).limit(200);
    return rows.map(({ task, meetingName }) => ({ ...task, meetingName }));
  }),
  suggestions: protectedProcedure.input(z.object({ meetingId: z.string() })).query(async ({ ctx, input }) => {
    const m = await ownedMeeting(input.meetingId, ctx.auth.user.id);
    if (!m.summary) return [];
    return db.select().from(meetingTaskSuggestions).where(and(
      eq(meetingTaskSuggestions.meetingId, m.id), eq(meetingTaskSuggestions.ownerId, ctx.auth.user.id),
      eq(meetingTaskSuggestions.summaryHash, summaryHash(m.summary)),
      eq(meetingTaskSuggestions.status, "pending"),
    )).orderBy(desc(meetingTaskSuggestions.createdAt)).limit(30);
  }),
  create: protectedProcedure.input(taskInput.extend({ meetingId: z.string().min(1) })).mutation(async ({ ctx, input }) => {
    const actor = ctx.auth.user.id;
    await ownedMeeting(input.meetingId, actor);
    if (!canAssignToSelf(actor, input.assigneeId)) throw new TRPCError({ code: "FORBIDDEN" });
    const [task] = await db.insert(meetingTasks).values({
      meetingId: input.meetingId, ownerId: actor, assigneeId: input.assigneeId ?? null,
      title: input.title, description: input.description ?? null, status: input.status,
      priority: input.priority, dueAt: input.dueAt ? new Date(input.dueAt) : null,
      completedAt: input.status === "completed" ? new Date() : null, changedBy: actor,
    }).returning();
    await emitTaskWebhookEvent({
      eventType: "task.created",
      task,
      idempotencyKey: buildTaskWebhookIdempotencyKey({
        eventType: "task.created",
        task,
      }),
    });
    return task;
  }),
  edit: protectedProcedure.input(taskInput.partial().extend({ id: z.string().min(1) })).mutation(async ({ ctx, input }) => {
    const actor = ctx.auth.user.id;
    if (input.assigneeId !== undefined && !canAssignToSelf(actor, input.assigneeId))
      throw new TRPCError({ code: "FORBIDDEN" });
    const [row] = await db.select({ task: meetingTasks }).from(meetingTasks)
      .innerJoin(meetings, eq(meetings.id, meetingTasks.meetingId))
      .where(and(eq(meetingTasks.id, input.id), eq(meetingTasks.ownerId, actor), eq(meetings.userId, actor)));
    if (!row) throw new TRPCError({ code: "NOT_FOUND" });
    const [task] = await db.update(meetingTasks).set({
      title: input.title, description: input.description, status: input.status,
      priority: input.priority, assigneeId: input.assigneeId,
      dueAt: input.dueAt === undefined ? undefined : input.dueAt ? new Date(input.dueAt) : null,
      completedAt: input.status === undefined ? undefined : nextCompletion(input.status, row.task.completedAt, new Date()),
      changedBy: actor, updatedAt: new Date(),
    }).where(and(eq(meetingTasks.id, input.id), eq(meetingTasks.ownerId, actor))).returning();
    if (!task) throw new TRPCError({ code: "CONFLICT" });
    const taskEventType =
      row.task.status !== "completed" && task.status === "completed"
        ? "task.completed"
        : "task.updated";
    await emitTaskWebhookEvent({
      eventType: taskEventType,
      task,
      idempotencyKey: buildTaskWebhookIdempotencyKey({
        eventType: taskEventType,
        task,
      }),
    });
    return task;
  }),
  remove: protectedProcedure.input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
    const [task] = await db.delete(meetingTasks).where(and(
      eq(meetingTasks.id, input.id), eq(meetingTasks.ownerId, ctx.auth.user.id)
    )).returning();
    if (!task) throw new TRPCError({ code: "NOT_FOUND" });
    await emitTaskWebhookEvent({
      eventType: "task.deleted",
      task,
      idempotencyKey: buildTaskWebhookIdempotencyKey({
        eventType: "task.deleted",
        task,
      }),
    });
    return { id: task.id };
  }),
  history: protectedProcedure.input(z.object({ id: z.string() })).query(async ({ ctx, input }) => {
    const actor = ctx.auth.user.id;
    const [task] = await db.select({ id: meetingTasks.id }).from(meetingTasks)
      .innerJoin(meetings, eq(meetings.id, meetingTasks.meetingId))
      .where(and(eq(meetingTasks.id, input.id), eq(meetingTasks.ownerId, actor), eq(meetings.userId, actor)));
    if (!task) throw new TRPCError({ code: "NOT_FOUND" });
    return db.select().from(meetingTaskAudit).where(eq(meetingTaskAudit.taskId, task.id))
      .orderBy(desc(meetingTaskAudit.createdAt)).limit(100);
  }),
  accept: protectedProcedure.input(taskInput.pick({
    title: true, description: true, priority: true, dueAt: true, assigneeId: true,
  }).extend({ suggestionId: z.string().min(1) })).mutation(async ({ ctx, input }) => {
    const actor = ctx.auth.user.id;
    if (!canAssignToSelf(actor, input.assigneeId)) throw new TRPCError({ code: "FORBIDDEN" });
    const [suggestion] = await db.select({ id: meetingTaskSuggestions.id }).from(meetingTaskSuggestions)
      .innerJoin(meetings, eq(meetings.id, meetingTaskSuggestions.meetingId))
      .where(and(eq(meetingTaskSuggestions.id, input.suggestionId), eq(meetingTaskSuggestions.ownerId, actor),
        eq(meetings.userId, actor), eq(meetingTaskSuggestions.status, "pending")));
    if (!suggestion) throw new TRPCError({ code: "NOT_FOUND" });
    let createdId: string | undefined;
    try {
      const result = await db.execute(sql<{ id: string }>`SELECT accept_meeting_task_suggestion(${input.suggestionId}, ${actor}, ${input.title}, ${input.description ?? null}, ${input.priority}, ${input.dueAt ? new Date(input.dueAt) : null}, ${input.assigneeId ?? null}) AS id`);
      createdId = typeof result.rows[0]?.id === "string" ? result.rows[0].id : undefined;
    } catch {
      throw new TRPCError({ code: "CONFLICT", message: "Suggestion already resolved or not saved." });
    }
    if (createdId) {
      const [acceptedTask] = await db
        .select()
        .from(meetingTasks)
        .where(and(eq(meetingTasks.id, createdId), eq(meetingTasks.ownerId, actor)));
      if (acceptedTask) {
        await emitTaskWebhookEvent({
          eventType: "task.created",
          task: acceptedTask,
          idempotencyKey: buildTaskWebhookIdempotencyKey({
            eventType: "task.created",
            task: acceptedTask,
          }),
        });
      }
    }
    return { id: createdId };
  }),
  reject: protectedProcedure.input(z.object({ suggestionId: z.string() })).mutation(async ({ ctx, input }) => {
    const [row] = await db.update(meetingTaskSuggestions)
      .set({ status: "rejected", updatedAt: new Date() })
      .where(and(eq(meetingTaskSuggestions.id, input.suggestionId),
        eq(meetingTaskSuggestions.ownerId, ctx.auth.user.id),
        eq(meetingTaskSuggestions.status, "pending"))).returning({ id: meetingTaskSuggestions.id });
    if (!row) throw new TRPCError({ code: "NOT_FOUND" });
    return row;
  }),
  suggestFromSummary: protectedProcedure.input(z.object({ meetingId: z.string() })).mutation(async ({ ctx, input }) => {
    const m = await ownedMeeting(input.meetingId, ctx.auth.user.id);
    if (!m.summary) throw new TRPCError({ code: "BAD_REQUEST", message: "No meeting summary." });
    let extractedCount = 0;
    try { extractedCount = await extractMeetingTasks(m.id, m.summary); }
    catch { throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Extraction failed. Retry later." }); }
    if (extractedCount > 0) {
      const hash = summaryHash(m.summary);
      const [pendingRow] = await db
        .select({ value: count() })
        .from(meetingTaskSuggestions)
        .where(
          and(
            eq(meetingTaskSuggestions.meetingId, m.id),
            eq(meetingTaskSuggestions.ownerId, ctx.auth.user.id),
            eq(meetingTaskSuggestions.summaryHash, hash),
            eq(meetingTaskSuggestions.status, "pending")
          )
        );
      if (Number(pendingRow?.value ?? 0) > 0) {
        await emitSlackLifecycleNotification({
          eventType: "meeting.follow_up_tasks_generated",
          userId: ctx.auth.user.id,
          meetingId: m.id,
          lifecycleKey: hash,
        });
      }
    }
    return { ok: true };
  }),
});
