import { and, eq, isNull } from "drizzle-orm";
import type { db } from "@/db";
import { meetings } from "@/db/schema";

type Source = { meetingId: string; userId: string; transcriptUrl: string };
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function currentSource(client: typeof db | Transaction, source: Source) {
  return client
    .select({ id: meetings.id })
    .from(meetings)
    .where(and(
      eq(meetings.id, source.meetingId),
      eq(meetings.userId, source.userId),
      eq(meetings.transcriptUrl, source.transcriptUrl),
      isNull(meetings.transcriptPurgedAt),
      isNull(meetings.redactedAt)
    ));
}

export async function hasCurrentTranscript(client: typeof db, source: Source) {
  if (!source.transcriptUrl?.trim()) return false;
  return (await currentSource(client, source)).length > 0;
}

// The retention UPDATE takes the same row lock. It either deletes our output
// after we commit, or commits first and makes the predicate fail on recheck.
export async function withCurrentTranscript(
  client: typeof db,
  source: Source,
  write: (tx: Transaction) => Promise<number>
) {
  if (!source.transcriptUrl?.trim()) return 0;
  return client.transaction(async (tx) => {
    const [meeting] = await currentSource(tx, source).for("update");
    return meeting ? write(tx) : 0;
  });
}
