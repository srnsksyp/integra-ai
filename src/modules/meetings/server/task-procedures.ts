import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { meetings, meetingTasks, meetingTaskSuggestions, meetingTaskAudit } from "@/db/schema";
import { createTRPCRouter, workspaceProcedure } from "@/trpc/init";
import { canAssignToSelf, nextCompletion, summaryHash, taskInput, taskPriority, taskStatus } from "./task-logic";
import { extractMeetingTasks } from "./task-extraction";
import {
  buildTaskWebhookIdempotencyKey,
  emitTaskWebhookEvent,
} from "@/modules/webhooks/server/emit";

async function ownedMeeting(id: string, workspaceId: string) {
  const [m] = await db.select({ id: meetings.id, summary: meetings.summary })
    .from(meetings).where(and(eq(meetings.id, id), eq(meetings.workspaceId, workspaceId)));
  if (!m) throw new TRPCError({ code: "NOT_FOUND" });
  return m;
}
export const meetingTasksRouter = createTRPCRouter({
  list: workspaceProcedure("view").input(z.object({
    meetingId: z.string().optional(), status: taskStatus.optional(),
    priority: taskPriority.optional(), showCompleted: z.boolean().default(false),
  }).default({})).query(async ({ ctx, input }) => {
    const rows = await db.select({ task: meetingTasks, meetingName: meetings.name })
      .from(meetingTasks).innerJoin(meetings, eq(meetings.id, meetingTasks.meetingId))
      .where(and(eq(meetingTasks.ownerId, ctx.workspace.ownerUserId), inArray(meetingTasks.meetingId, db.select({ id: meetings.id }).from(meetings).where(eq(meetings.workspaceId, ctx.workspace.id))), eq(meetings.workspaceId, ctx.workspace.id),
        input.meetingId ? eq(meetingTasks.meetingId, input.meetingId) : undefined,
        input.status ? eq(meetingTasks.status, input.status) : undefined,
        input.priority ? eq(meetingTasks.priority, input.priority) : undefined,
        !input.showCompleted && !input.status ? ne(meetingTasks.status, "completed") : undefined
      )).orderBy(desc(meetingTasks.createdAt)).limit(200);
    return rows.map(({ task, meetingName }) => ({ ...task, meetingName }));
  }),
  suggestions: workspaceProcedure("view").input(z.object({ meetingId: z.string() })).query(async ({ ctx, input }) => {
    const m = await ownedMeeting(input.meetingId, ctx.workspace.id);
    if (!m.summary) return [];
    return db.select().from(meetingTaskSuggestions).where(and(
      eq(meetingTaskSuggestions.meetingId, m.id), eq(meetingTaskSuggestions.ownerId, ctx.workspace.ownerUserId), inArray(meetingTaskSuggestions.meetingId, db.select({ id: meetings.id }).from(meetings).where(eq(meetings.workspaceId, ctx.workspace.id))),
      eq(meetingTaskSuggestions.summaryHash, summaryHash(m.summary)),
      eq(meetingTaskSuggestions.status, "pending"),
    )).orderBy(desc(meetingTaskSuggestions.createdAt)).limit(30);
  }),
  create: workspaceProcedure("create").input(taskInput.extend({ meetingId: z.string().min(1) })).mutation(async ({ ctx, input }) => {
    const actor = ctx.workspace.ownerUserId;
    await ownedMeeting(input.meetingId, ctx.workspace.id);
    if (!canAssignToSelf(ctx.auth.user.id, input.assigneeId)) throw new TRPCError({ code: "FORBIDDEN" });
    const [task] = await db.insert(meetingTasks).values({
      meetingId: input.meetingId, ownerId: actor, assigneeId: input.assigneeId ?? null,
      title: input.title, description: input.description ?? null, status: input.status,
      priority: input.priority, dueAt: input.dueAt ? new Date(input.dueAt) : null,
      completedAt: input.status === "completed" ? new Date() : null, changedBy: ctx.auth.user.id,
    }).returning();
    if (ctx.workspace.personalUserId) await emitTaskWebhookEvent({
      eventType: "task.created",
      task,
      idempotencyKey: buildTaskWebhookIdempotencyKey({
        eventType: "task.created",
        task,
      }),
    });
    return task;
  }),
  edit: workspaceProcedure("manage").input(taskInput.partial().extend({ id: z.string().min(1) })).mutation(async ({ ctx, input }) => {
    if (input.assigneeId !== undefined && !canAssignToSelf(ctx.auth.user.id, input.assigneeId))
      throw new TRPCError({ code: "FORBIDDEN" });
    const [row] = await db.select({ task: meetingTasks }).from(meetingTasks)
      .innerJoin(meetings, eq(meetings.id, meetingTasks.meetingId))
      .where(and(eq(meetingTasks.id, input.id), eq(meetingTasks.ownerId, ctx.workspace.ownerUserId), inArray(meetingTasks.meetingId, db.select({ id: meetings.id }).from(meetings).where(eq(meetings.workspaceId, ctx.workspace.id))), eq(meetings.workspaceId, ctx.workspace.id)));
    if (!row) throw new TRPCError({ code: "NOT_FOUND" });
    const [task] = await db.update(meetingTasks).set({
      title: input.title, description: input.description, status: input.status,
      priority: input.priority, assigneeId: input.assigneeId,
      dueAt: input.dueAt === undefined ? undefined : input.dueAt ? new Date(input.dueAt) : null,
      completedAt: input.status === undefined ? undefined : nextCompletion(input.status, row.task.completedAt, new Date()),
      changedBy: ctx.auth.user.id, updatedAt: new Date(),
    }).where(and(eq(meetingTasks.id, input.id), eq(meetingTasks.ownerId, ctx.workspace.ownerUserId), inArray(meetingTasks.meetingId, db.select({ id: meetings.id }).from(meetings).where(eq(meetings.workspaceId, ctx.workspace.id))))).returning();
    if (!task) throw new TRPCError({ code: "CONFLICT" });
    const taskEventType =
      row.task.status !== "completed" && task.status === "completed"
        ? "task.completed"
        : "task.updated";
    if (ctx.workspace.personalUserId) await emitTaskWebhookEvent({
      eventType: taskEventType,
      task,
      idempotencyKey: buildTaskWebhookIdempotencyKey({
        eventType: taskEventType,
        task,
      }),
    });
    return task;
  }),
  remove: workspaceProcedure("manage").input(z.object({ id: z.string() })).mutation(async ({ ctx, input }) => {
    const [task] = await db.delete(meetingTasks).where(and(
      eq(meetingTasks.id, input.id), eq(meetingTasks.ownerId, ctx.workspace.ownerUserId), inArray(meetingTasks.meetingId, db.select({ id: meetings.id }).from(meetings).where(eq(meetings.workspaceId, ctx.workspace.id)))
    )).returning();
    if (!task) throw new TRPCError({ code: "NOT_FOUND" });
    if (ctx.workspace.personalUserId) await emitTaskWebhookEvent({
      eventType: "task.deleted",
      task,
      idempotencyKey: buildTaskWebhookIdempotencyKey({
        eventType: "task.deleted",
        task,
      }),
    });
    return { id: task.id };
  }),
  history: workspaceProcedure("view").input(z.object({ id: z.string() })).query(async ({ ctx, input }) => {
    const [task] = await db.select({ id: meetingTasks.id }).from(meetingTasks)
      .innerJoin(meetings, eq(meetings.id, meetingTasks.meetingId))
      .where(and(eq(meetingTasks.id, input.id), eq(meetingTasks.ownerId, ctx.workspace.ownerUserId), inArray(meetingTasks.meetingId, db.select({ id: meetings.id }).from(meetings).where(eq(meetings.workspaceId, ctx.workspace.id))), eq(meetings.workspaceId, ctx.workspace.id)));
    if (!task) throw new TRPCError({ code: "NOT_FOUND" });
    return db.select().from(meetingTaskAudit).where(eq(meetingTaskAudit.taskId, task.id))
      .orderBy(desc(meetingTaskAudit.createdAt)).limit(100);
  }),
  accept: workspaceProcedure("manage").input(taskInput.pick({
    title: true, description: true, priority: true, dueAt: true, assigneeId: true,
  }).extend({ suggestionId: z.string().min(1) })).mutation(async ({ ctx, input }) => {
    const ownerId = ctx.workspace.ownerUserId;
    const actorId = ctx.auth.user.id;
    if (!canAssignToSelf(actorId, input.assigneeId)) throw new TRPCError({ code: "FORBIDDEN" });
    const [suggestion] = await db.select({ id: meetingTaskSuggestions.id }).from(meetingTaskSuggestions)
      .innerJoin(meetings, eq(meetings.id, meetingTaskSuggestions.meetingId))
      .where(and(eq(meetingTaskSuggestions.id, input.suggestionId), eq(meetingTaskSuggestions.ownerId, ctx.workspace.ownerUserId), inArray(meetingTaskSuggestions.meetingId, db.select({ id: meetings.id }).from(meetings).where(eq(meetings.workspaceId, ctx.workspace.id))),
        eq(meetings.workspaceId, ctx.workspace.id), eq(meetingTaskSuggestions.status, "pending")));
    if (!suggestion) throw new TRPCError({ code: "NOT_FOUND" });
    let createdId: string | undefined;
    try {
      const result = await db.execute(sql<{ id: string }>`SELECT accept_meeting_task_suggestion(${input.suggestionId}, ${ctx.workspace.id}, ${ownerId}, ${actorId}, ${input.title}, ${input.description ?? null}, ${input.priority}, ${input.dueAt ? new Date(input.dueAt) : null}, ${input.assigneeId ?? null}) AS id`);
      createdId = typeof result.rows[0]?.id === "string" ? result.rows[0].id : undefined;
    } catch {
      throw new TRPCError({ code: "CONFLICT", message: "Suggestion already resolved or not saved." });
    }
    if (createdId) {
      const [acceptedTask] = await db
        .select()
        .from(meetingTasks)
        .where(and(eq(meetingTasks.id, createdId), eq(meetingTasks.ownerId, ctx.workspace.ownerUserId), inArray(meetingTasks.meetingId, db.select({ id: meetings.id }).from(meetings).where(eq(meetings.workspaceId, ctx.workspace.id)))));
      if (acceptedTask) {
        if (ctx.workspace.personalUserId) await emitTaskWebhookEvent({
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
  reject: workspaceProcedure("manage").input(z.object({ suggestionId: z.string() })).mutation(async ({ ctx, input }) => {
    const [row] = await db.update(meetingTaskSuggestions)
      .set({ status: "rejected", updatedAt: new Date() })
      .where(and(eq(meetingTaskSuggestions.id, input.suggestionId),
        eq(meetingTaskSuggestions.ownerId, ctx.workspace.ownerUserId), inArray(meetingTaskSuggestions.meetingId, db.select({ id: meetings.id }).from(meetings).where(eq(meetings.workspaceId, ctx.workspace.id))),
        eq(meetingTaskSuggestions.status, "pending"))).returning({ id: meetingTaskSuggestions.id });
    if (!row) throw new TRPCError({ code: "NOT_FOUND" });
    return row;
  }),
  suggestFromSummary: workspaceProcedure("manage").input(z.object({ meetingId: z.string() })).mutation(async ({ ctx, input }) => {
    const m = await ownedMeeting(input.meetingId, ctx.workspace.id);
    if (!m.summary) throw new TRPCError({ code: "BAD_REQUEST", message: "No meeting summary." });
    try { await extractMeetingTasks(m.id, m.summary); }
    catch { throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Extraction failed. Retry later." }); }
    return { ok: true };
  }),
});
