import assert from "node:assert/strict";
import { test } from "node:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { regenerationClaimWhere, staleSummaryRunWhere, summaryRunWhere } from "../summary-run";

const data = { meetingId: "meeting-1", transcriptUrl: "https://example.test/transcript" };
const dialect = new PgDialect();

test("run guards fence stale jobs without depending on refreshable transcript URLs", () => {
  const { sql, params } = dialect.sqlToQuery(summaryRunWhere({ ...data, runId: "run-2" })!);
  assert.match(sql, /"status" =/);
  assert.match(sql, /"summary_run_id" =/);
  assert.doesNotMatch(sql, /"transcript_url"/);
  assert.match(sql, /"transcript_purged_at" is null/);
  assert.match(sql, /"redacted_at" is null/);
  assert.deepEqual(params, [data.meetingId, "processing", "run-2"]);
});

test("legacy events cannot modify newly claimed jobs", () => {
  const { sql, params } = dialect.sqlToQuery(summaryRunWhere(data)!);
  assert.match(sql, /"summary_run_id" is null/);
  assert.deepEqual(params, [data.meetingId, "processing"]);
});

test("regeneration atomically claims only a completed owner-scoped snapshot", () => {
  const { sql, params } = dialect.sqlToQuery(regenerationClaimWhere({
    ...data, userId: "owner-1", previousRunId: "run-1",
  })!);
  assert.match(sql, /"user_id" =/);
  assert.match(sql, /"status" =/);
  assert.match(sql, /"summary_run_id" =/);
  assert.match(sql, /"transcript_purged_at" is null/);
  assert.deepEqual(params, [data.meetingId, "owner-1", "completed", data.transcriptUrl, "run-1"]);
});

test("a refreshed URL does not invalidate load, save, failure or rollback guards", () => {
  const before = dialect.sqlToQuery(summaryRunWhere({ ...data, runId: "run-2" })!);
  const after = dialect.sqlToQuery(summaryRunWhere({
    ...data, transcriptUrl: "https://example.test/refreshed", runId: "run-2",
  })!);
  assert.deepEqual(before, after);
});

test("stale run recovery targets only claimed, retained processing rows past the cutoff", () => {
  const now = new Date("2026-06-01T12:00:00Z");
  const { sql, params } = dialect.sqlToQuery(staleSummaryRunWhere(now)!);
  assert.match(sql, /"status" =/);
  assert.match(sql, /"summary_run_id" is not null/);
  assert.match(sql, /"transcript_url" is not null/);
  assert.match(sql, /btrim\("meetings"\."transcript_url"\) <> ''/);
  assert.match(sql, /"transcript_purged_at" is null/);
  assert.match(sql, /"redacted_at" is null/);
  assert.match(sql, /"updated_at" <=/);
  assert.doesNotMatch(sql, /"ended_at"/);
  assert.equal(params[0], "processing");
  assert.equal(new Date(String(params[1])).toISOString(), "2026-06-01T11:00:00.000Z");
});
