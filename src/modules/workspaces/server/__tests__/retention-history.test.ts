import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

test("retention history survives meeting deletion and remains workspace scoped", async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE TABLE "user" (id text PRIMARY KEY);
    CREATE TABLE meetings (id text PRIMARY KEY, user_id text NOT NULL, workspace_id text NOT NULL);
    INSERT INTO "user" VALUES ('alice');
    INSERT INTO meetings VALUES ('legacy','alice','personal:alice'), ('shared','alice','org:team');
  `);
  await pg.exec(readFileSync("drizzle/0007_retention_deletion.sql", "utf8"));
  await pg.exec(`
    INSERT INTO meeting_deletion_requests(id,user_id,meeting_id,target_meeting_id,target_meeting_name,scope,idempotency_key,step_states)
      VALUES ('legacy-request','alice','legacy','legacy','Old','meeting','legacy','{}');
    INSERT INTO meeting_export_requests(id,user_id,meeting_id,target_meeting_id,target_meeting_name)
      VALUES ('legacy-export','alice','legacy','legacy','Old');
    INSERT INTO meeting_deletion_audit(id,user_id,meeting_id,target_meeting_id,action,status)
      VALUES ('legacy-audit','alice','legacy','legacy','deleted','success'), ('policy','alice',NULL,NULL,'policy_updated','success');
    DELETE FROM meetings WHERE id='legacy';
  `);
  await pg.exec(readFileSync("drizzle/0016_retention_workspace_history.sql", "utf8"));
  assert.deepEqual((await pg.query("SELECT workspace_id, meeting_id FROM meeting_export_requests")).rows,
    [{ workspace_id: "personal:alice", meeting_id: null }]);
  assert.deepEqual((await pg.query("SELECT DISTINCT workspace_id FROM meeting_deletion_audit")).rows,
    [{ workspace_id: "personal:alice" }]);
  await pg.exec(`
    INSERT INTO meeting_deletion_requests(id,user_id,workspace_id,meeting_id,target_meeting_id,target_meeting_name,scope,idempotency_key,step_states)
      VALUES ('org-request','alice','org:team','shared','shared','Shared','meeting','org','{}');
    DELETE FROM meetings WHERE id='shared';
  `);
  const load = createRequire(__filename);
  const path = load.resolve("@/db");
  const previous = load.cache[path];
  load.cache[path] = Object.assign(new Module(path), { loaded: true, exports: { db: drizzle(pg) } });
  t.after(() => { if (previous) load.cache[path] = previous; else delete load.cache[path]; });
  const { createDrizzleDeletionStore } = load("@/modules/retention/server/drizzle-store") as typeof import("@/modules/retention/server/drizzle-store");
  const personal = createDrizzleDeletionStore("personal:alice");
  const org = createDrizzleDeletionStore("org:team");
  assert.ok(await personal.getDeletionRequest("legacy-request", "alice"));
  assert.equal(await personal.getDeletionRequest("org-request", "alice"), null);
  assert.equal(await org.getDeletionRequest("legacy-request", "alice"), null);
  assert.ok(await org.getDeletionRequest("org-request", "alice"));
  assert.equal(await personal.cancelDeletionRequestRecord("org-request", "alice", "alice", new Date()), null);
  await createDrizzleDeletionStore().appendAuditLog({
    userId: "alice", actorId: null, meetingId: null, targetMeetingId: "shared",
    targetMeetingName: "Shared", deletionRequestId: "org-request", action: "deletion_completed", status: "success",
  });
  assert.deepEqual((await pg.query("SELECT workspace_id FROM meeting_deletion_audit WHERE action='deletion_completed'")).rows,
    [{ workspace_id: "org:team" }]);
  await assert.rejects(pg.exec("UPDATE meeting_deletion_audit SET workspace_id='org:team' WHERE id='policy'"), /append-only/);
  await assert.rejects(pg.exec("DELETE FROM meeting_deletion_audit WHERE id='policy'"), /append-only/);
  await pg.exec("DELETE FROM \"user\" WHERE id='alice'");
  assert.equal((await pg.query<{ total: number }>("SELECT count(*)::int AS total FROM meeting_deletion_audit WHERE user_id IS NULL")).rows[0].total, 3);
});
