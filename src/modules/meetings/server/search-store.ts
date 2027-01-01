import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { meetings, meetingSearchIndexes, meetingSearchPassages } from "@/db/schema";
import { fetchTranscriptText, parseTranscript } from "./fetch-transcript";
import { validateProviderAssetUrl } from "./media-access";
import type { IndexDependencies, IndexSource } from "./search-index";

import { eligibleMeetings, cleanupSql } from "./search-queries";

function sourceFromRow(row: Record<string, unknown> | undefined): IndexSource | null {
  if (!row) return null;
  return { id: String(row.id), sourceHash: String(row.source_hash),
    summary: row.summary == null ? null : String(row.summary),
    transcriptUrl: row.transcript_url == null ? null : String(row.transcript_url) };
}

export const searchIndexStore: IndexDependencies = {
  async load(id) {
    const result = await db.execute(sql`SELECT * FROM (${eligibleMeetings}) e WHERE e.id = ${id}`);
    return sourceFromRow(result.rows[0]);
  },
  async isIndexed(source, model) {
    const result = await db.execute(sql`SELECT 1 FROM meeting_search_indexes
      WHERE meeting_id = ${source.id} AND source_hash = ${source.sourceHash} AND model = ${model}`);
    return !!result.rows.length;
  },
  async transcript(url) {
    const validated = validateProviderAssetUrl(url);
    if (!validated.ok) throw new Error("Invalid transcript URL");
    return parseTranscript(await fetchTranscriptText(validated.url, { timeoutMs: 20000, rejectRedirects: true }));
  },
  async replace(source, model, passages) {
    return db.transaction(async tx => {
      await tx.select({ id: meetings.id }).from(meetings).where(eq(meetings.id, source.id)).for("update");
      const current = await tx.execute(sql`SELECT * FROM (${eligibleMeetings}) e WHERE e.id = ${source.id}`);
      if (sourceFromRow(current.rows[0])?.sourceHash !== source.sourceHash) return false;
      const existing = await tx.execute(sql`SELECT 1 FROM meeting_search_indexes
        WHERE meeting_id = ${source.id} AND source_hash = ${source.sourceHash} AND model = ${model}`);
      if (existing.rows.length) return false;
      await tx.delete(meetingSearchIndexes).where(eq(meetingSearchIndexes.meetingId, source.id));
      await tx.insert(meetingSearchIndexes).values({ meetingId: source.id, sourceHash: source.sourceHash, model });
      for (let offset = 0; offset < passages.length; offset += 24) {
        await tx.insert(meetingSearchPassages).values(passages.slice(offset, offset + 24).map((p, index) => ({
          meetingId: source.id, ordinal: offset + index, kind: p.kind, excerpt: p.excerpt,
          timestampSeconds: p.timestamp, embedding: p.embedding,
        })));
      }
      return true;
    });
  },
};

export async function cleanAndFindMissing(model: string): Promise<string[]> {
  await db.execute(cleanupSql(model));
  const result = await db.execute(sql`WITH eligible AS (${eligibleMeetings})
    SELECT e.id FROM eligible e LEFT JOIN meeting_search_indexes i ON i.meeting_id = e.id
    WHERE i.meeting_id IS NULL ORDER BY random() LIMIT 20`);
  return result.rows.map(row => String(row.id));
}
