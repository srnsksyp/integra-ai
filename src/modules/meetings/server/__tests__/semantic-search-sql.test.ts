import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { sql } from "drizzle-orm";
import { cleanupSql, eligibleMeetings, searchCandidatesSql } from "../search-queries";
import { EMBEDDING_DIMENSION } from "../semantic-ranking";

test("PostgreSQL migration and retrieval enforce tenant, freshness, access, deletion, ranking and cascade", async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`
      CREATE TABLE meetings (id text PRIMARY KEY, name text, user_id text, summary text, transcript_url text,
        status text, redacted_at timestamp, transcript_purged_at timestamp, created_at timestamp DEFAULT now());
      CREATE TABLE meeting_access_policies (meeting_id text PRIMARY KEY, allow_transcript boolean, revoked_at timestamp, policy_version integer);
      CREATE TABLE meeting_deletion_requests (target_meeting_id text, scope text, status text);
      INSERT INTO meetings(id,name,user_id,summary,status) VALUES
        ('a','A','alice','first','completed'), ('b','B','bob','secret','completed'),
        ('c','C','alice','second','completed'), ('d','D','alice','third','completed');
    `);
    await pg.exec(readFileSync("drizzle/0015_meeting_semantic_search.sql", "utf8"));
    const db = drizzle(pg);
    const vector = Array.from({ length: EMBEDDING_DIMENSION }, (_, i) => i === 0 ? 1 : 0);
    const aligned = '{' + vector.join(',') + '}';
    const weaker = '{' + [0.5, Math.sqrt(0.75), ...vector.slice(2)].join(',') + '}';
    await db.execute(sql`INSERT INTO meeting_search_indexes(meeting_id,source_hash,model)
      SELECT id, source_hash, 'model' FROM (${eligibleMeetings}) e`);
    await db.execute(sql`INSERT INTO meeting_search_passages(meeting_id,ordinal,kind,excerpt,timestamp_seconds,embedding) VALUES
      ('a',0,'transcript','first',12,${aligned}::double precision[]),
      ('b',0,'summary','secret',NULL,${aligned}::double precision[]),
      ('c',0,'summary','second',NULL,${weaker}::double precision[]),
      ('d',0,'summary','third',NULL,${weaker}::double precision[])`);
    const search = async (owner = "alice", model = "model") => (await db.execute(searchCandidatesSql(owner, model, vector, 10))).rows;
    assert.deepEqual((await search()).map(row => row.id), ["a", "c", "d"]);
    assert.equal((await search())[0].timestamp_seconds, 12);
    assert.deepEqual((await search("bob")).map(row => row.id), ["b"]);
    assert.deepEqual(await search("unknown"), []);
    assert.deepEqual(await search("alice", "new-model"), []);
    await pg.exec("UPDATE meetings SET summary='changed' WHERE id='a'; INSERT INTO meeting_access_policies VALUES ('c',false,NULL,2); INSERT INTO meeting_deletion_requests VALUES ('d','transcript','pending');");
    assert.deepEqual(await search(), []);
    await db.execute(cleanupSql("model"));
    assert.deepEqual((await pg.query("SELECT meeting_id FROM meeting_search_passages")).rows, [{ meeting_id: "b" }]);
    await pg.exec("DELETE FROM meetings WHERE id='b'");
    assert.deepEqual(await search("bob"), []);
    assert.equal((await pg.query("SELECT * FROM meeting_search_passages")).rows.length, 0);
  } finally {
    await pg.close();
  }
});
