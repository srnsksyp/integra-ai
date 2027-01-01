import { randomUUID } from "node:crypto";
import { and, desc, eq, isNotNull, ne } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import OpenAI from "openai";
import { db } from "@/db";
import { agents, meetings } from "@/db/schema";
import { boundedContext, contextHash, BRIEF_SYSTEM_PROMPT, withSourceReferences } from "./brief-context";

async function loadContext(id: string, userId: string) {
  const [row] = await db.select({ meeting: meetings, agentId: agents.id, instructions: agents.instructions })
    .from(meetings).innerJoin(agents, and(eq(agents.id, meetings.agentId), eq(agents.userId, userId)))
    .where(and(eq(meetings.id, id), eq(meetings.userId, userId)));
  if (!row) throw new TRPCError({ code: "NOT_FOUND" });
  if (row.meeting.status !== "upcoming") throw new TRPCError({ code: "BAD_REQUEST", message: "Preparation is only available for upcoming meetings." });
  const history = await db.select({ id: meetings.id, name: meetings.name, summary: meetings.summary })
    .from(meetings).where(and(eq(meetings.userId, userId), eq(meetings.agentId, row.agentId), eq(meetings.status, "completed"), ne(meetings.id, id), isNotNull(meetings.summary)))
    .orderBy(desc(meetings.endedAt), desc(meetings.id)).limit(5);
  const originalContext = { name: row.meeting.name, agenda: row.meeting.agenda, agent: row.instructions, history };
  const context = boundedContext(originalContext);
  // Fingerprint all authorized source data, including text beyond prompt limits.
  return { row, context, hash: contextHash(originalContext) };
}

export async function getPreparationBrief(id: string, userId: string) {
  const { row, hash, context } = await loadContext(id, userId);
  return { brief: row.meeting.preparationContextHash === hash ? row.meeting.preparationBrief : null, sources: context.history.map(({ id, name }) => ({ id, name })) };
}

export async function generatePreparationBrief(id: string, userId: string, force: boolean) {
  const { row, context, hash } = await loadContext(id, userId);
  if (!force && row.meeting.preparationContextHash === hash && row.meeting.preparationBrief) return getPreparationBrief(id, userId);
  const requestId = randomUUID();
  const [claimed] = await db.update(meetings).set({ preparationRequestId: requestId })
    .where(and(eq(meetings.id, id), eq(meetings.userId, userId), eq(meetings.status, "upcoming"))).returning({ id: meetings.id });
  if (!claimed) throw new TRPCError({ code: "CONFLICT" });
  let brief: string;
  try {
    const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 20000, maxRetries: 0 });
    const response = await client.chat.completions.create({ model: "gpt-4o-mini", max_completion_tokens: 900, messages: [{ role: "system", content: BRIEF_SYSTEM_PROMPT }, { role: "user", content: JSON.stringify(context) }] });
    brief = response.choices[0]?.message.content?.trim() ?? "";
    if (!brief) throw new Error("Empty brief");
    brief = withSourceReferences(brief, context);
  } catch {
    throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Unable to generate preparation brief. Please retry." });
  }
  const latest = await loadContext(id, userId);
  if (latest.hash !== hash) throw new TRPCError({ code: "CONFLICT", message: "Meeting context changed. Please retry." });
  const [saved] = await db.update(meetings).set({ preparationBrief: brief, preparationContextHash: hash, preparationRequestId: null })
    .where(and(eq(meetings.id, id), eq(meetings.userId, userId), eq(meetings.status, "upcoming"), eq(meetings.preparationRequestId, requestId))).returning({ id: meetings.id });
  if (!saved) throw new TRPCError({ code: "CONFLICT" });
  return getPreparationBrief(id, userId);
}

export async function dismissPreparationBrief(id: string, userId: string) {
  const [saved] = await db.update(meetings).set({ preparationBrief: null, preparationContextHash: null, preparationRequestId: null })
    .where(and(eq(meetings.id, id), eq(meetings.userId, userId), eq(meetings.status, "upcoming"))).returning({ id: meetings.id });
  if (!saved) throw new TRPCError({ code: "NOT_FOUND" });
  return { dismissed: true };
}
