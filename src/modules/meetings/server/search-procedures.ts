import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";
import { OpenAIEmbeddingProvider } from "./embedding-provider";
import { retrieveSemanticResults } from "./search-retrieval";
import { eligibleMeetings, validIndex, searchCandidatesSql } from "./search-queries";

export const semanticSearchRouter = createTRPCRouter({
  search: protectedProcedure.input(z.object({
    query: z.string().trim().min(1).max(1000),
    limit: z.number().int().min(1).max(30).default(10),
  })).mutation(async ({ ctx, input }) => {
    const provider = new OpenAIEmbeddingProvider();
    const rows = await retrieveSemanticResults(ctx.auth.user.id, input.query, input.limit, provider, {
      async hasPassages(ownerId, model) {
        const available = await db.execute(sql`WITH eligible AS (${eligibleMeetings})
          SELECT 1 ${validIndex(model)} WHERE e.user_id = ${ownerId} LIMIT 1`);
        return !!available.rows.length;
      },
      async rank(ownerId, model, vector, limit) {
        return (await db.execute(searchCandidatesSql(ownerId, model, vector, limit))).rows;
      },
    });
    return rows.map(row => ({
      meetingId: String(row.id), meetingName: String(row.name), ordinal: Number(row.ordinal),
      kind: row.kind === "transcript" ? "transcript" as const : "summary" as const,
      excerpt: String(row.excerpt),
      timestamp: row.timestamp_seconds == null ? null : Number(row.timestamp_seconds),
      confidence: Number(row.confidence),
    }));
  }),
});
