import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";
import { OpenAIEmbeddingProvider } from "./embedding-provider";
import { cosineSimilarity } from "./semantic-ranking";

export const semanticSearchRouter = createTRPCRouter({
  search: protectedProcedure.input(z.object({
    query: z.string().trim().min(1).max(1000),
    limit: z.number().int().min(1).max(30).default(10),
  })).query(async ({ ctx, input }) => {
    const provider = new OpenAIEmbeddingProvider();
    const rows = await db.execute(sql`
      SELECT p.meeting_id, m.name, p.excerpt, p.timestamp_seconds,
             to_json(p.embedding) AS embedding
      FROM meeting_search_passages p
      JOIN meetings m ON m.id = p.meeting_id
      WHERE m.user_id = ${ctx.auth.user.id} AND m.status = 'completed'
        AND p.model = ${provider.model}
        AND p.source_hash = md5(coalesce(m.summary, '') || ':' || coalesce(m.transcript_url, ''))
      ORDER BY m.created_at DESC, p.meeting_id, p.ordinal
      LIMIT 2000
    `);
    if (!rows.rows.length) return [];
    let vector: number[];
    try { [vector] = await provider.embed([input.query]); }
    catch { throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Semantic search is temporarily unavailable." }); }
    return rows.rows.map(row => ({
      meetingId: String(row.meeting_id),
      meetingName: String(row.name),
      excerpt: String(row.excerpt),
      timestamp: row.timestamp_seconds == null ? null : Number(row.timestamp_seconds),
      confidence: cosineSimilarity(vector, Array.isArray(row.embedding) ? row.embedding.map(Number) : []),
    })).filter(row => row.confidence > 0).sort((a,b) => b.confidence-a.confidence).slice(0,input.limit);
  }),
});
