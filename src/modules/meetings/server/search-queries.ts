import { sql } from "drizzle-orm";

// Personal-owner tenancy is the current authorization model. Never trust an
// owner identifier from search input or an event. Recheck access at retrieval.
export const eligibleMeetings = sql`
  SELECT m.id, m.name, m.user_id, m.summary, m.transcript_url, m.created_at,
    md5(jsonb_build_array(m.user_id, m.summary, m.transcript_url,
      coalesce(a.policy_version, 1))::text) AS source_hash
  FROM meetings m
  LEFT JOIN meeting_access_policies a ON a.meeting_id = m.id
  WHERE m.status = 'completed' AND m.redacted_at IS NULL
    AND m.transcript_purged_at IS NULL
    AND coalesce(a.allow_transcript, true) AND a.revoked_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM meeting_deletion_requests d
      WHERE d.target_meeting_id = m.id
        AND d.scope IN ('transcript', 'assets', 'meeting')
        AND d.status IN ('pending', 'in_progress', 'completed', 'partial_failure')
    )
`;

export const validIndex = (model: string) => sql`
  FROM eligible e JOIN meeting_search_indexes i ON i.meeting_id = e.id
    AND i.source_hash = e.source_hash AND i.model = ${model}
  JOIN meeting_search_passages p ON p.meeting_id = e.id
`;

export function searchCandidatesSql(ownerId: string, model: string, vector: number[], limit: number) {
  const array = '{' + vector.join(',') + '}';
  return sql`
    WITH eligible AS (${eligibleMeetings}), candidates AS MATERIALIZED (
      SELECT e.id, e.name, p.ordinal, p.kind, p.excerpt, p.timestamp_seconds, p.embedding
      ${validIndex(model)} WHERE e.user_id = ${ownerId}
      ORDER BY e.created_at DESC, e.id, p.ordinal LIMIT 512
    )
    SELECT c.id, c.name, c.ordinal, c.kind, c.excerpt, c.timestamp_seconds,
      least(1.0, similarity.score) AS confidence
    FROM candidates c
    CROSS JOIN LATERAL (
      SELECT sum(x*y) AS score FROM unnest(c.embedding, ${array}::double precision[]) AS v(x,y)
    ) similarity
    WHERE similarity.score > 0
    ORDER BY confidence DESC, c.id, c.ordinal LIMIT ${limit}
  `;
}

export function cleanupSql(model: string) {
  return sql`WITH eligible AS (${eligibleMeetings})
    DELETE FROM meeting_search_indexes i WHERE NOT EXISTS (
      SELECT 1 FROM eligible e WHERE i.meeting_id = e.id AND i.source_hash = e.source_hash AND i.model = ${model}
    )`;
}
