import assert from "node:assert/strict";
import test from "node:test";
import Module, { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { NextRequest } from "next/server";
import { drizzle } from "drizzle-orm/pglite";
import { canChangeMember, hasWorkspacePermission } from "../permissions";

test("owner/admin member management cannot grant ownership or escalate admins", () => {
  assert.equal(canChangeMember("owner", "member", "admin"), true);
  assert.equal(canChangeMember("admin", "member", "viewer"), true);
  assert.equal(canChangeMember("admin", "admin", null), false);
  assert.equal(canChangeMember("admin", undefined, "admin"), false);
  assert.equal(canChangeMember("owner", "owner", null), false);
  assert.equal(canChangeMember("viewer", "member", null), false);
});

test("workspace migration backfills personal owners and real authorization guards deny other tenants and viewers", async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE TABLE "user" (id text PRIMARY KEY);
    CREATE TABLE agents (id text PRIMARY KEY, user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE);
    CREATE TABLE meetings (id text PRIMARY KEY, user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, agent_id text REFERENCES agents(id) ON DELETE SET NULL, status text NOT NULL, scheduled_at timestamptz);
    INSERT INTO "user" VALUES ('alice'), ('bob'), ('charlie'), ('new');
    INSERT INTO agents VALUES ('a','alice'), ('b','bob');
    INSERT INTO meetings(id,user_id,agent_id,status) VALUES ('m','alice','a','upcoming'), ('n','bob','b','upcoming');
  `);
  await pg.exec(readFileSync("drizzle/0012_agent_prompt_versions.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0013_meeting_series.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0014_organization_workspaces.sql", "utf8"));
  assert.deepEqual((await pg.query("SELECT id, workspace_id FROM meetings ORDER BY id")).rows, [
    { id: "m", workspace_id: "personal:alice" }, { id: "n", workspace_id: "personal:bob" },
  ]);
  assert.equal((await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM workspace_members WHERE role='owner'")).rows[0].n, 4);
  await assert.rejects(pg.exec("INSERT INTO meetings(id,user_id,agent_id,status,workspace_id) VALUES ('missing','alice','a','upcoming',NULL)"));
  await assert.rejects(pg.exec("INSERT INTO meetings(id,user_id,agent_id,status,workspace_id) VALUES ('cross','alice','b','upcoming','personal:alice')"));
  await assert.rejects(pg.exec("INSERT INTO agents VALUES ('wrong-owner','bob','personal:alice')"));
  await pg.exec(`
    INSERT INTO workspaces(id,name,owner_user_id) VALUES ('org:team','Team','alice');
    INSERT INTO workspace_members VALUES ('org:team','alice','owner'), ('org:team','bob','viewer'), ('org:team','charlie','member');
    INSERT INTO agents VALUES ('shared-a','alice','org:team');
    INSERT INTO meetings(id,user_id,agent_id,status,workspace_id) VALUES ('shared-m','alice','shared-a','upcoming','org:team');
  `);
  const load = createRequire(__filename);
  const key = load.resolve("@/db");
  const original = load.cache[key];
  load.cache[key] = Object.assign(new Module(key), { loaded: true, exports: { db: drizzle(pg) } });
  t.after(() => { if (original) load.cache[key] = original; else delete load.cache[key]; });
  const { requireWorkspacePermission, requireMeetingPermission, ensurePersonalWorkspace, resolveMeetingLinkWorkspace } = load("../access") as typeof import("../access");
  assert.equal((await requireWorkspacePermission("bob", "org:team", "view")).role, "viewer");
  for (const permission of ["join", "create", "manage", "export", "delete", "members"] as const) {
    await assert.rejects(requireMeetingPermission("bob", "org:team", "shared-m", permission), { code: "FORBIDDEN" });
  }
  assert.equal((await requireMeetingPermission("charlie", "org:team", "shared-m", "join")).meeting.id, "shared-m");
  await assert.rejects(requireMeetingPermission("charlie", "org:team", "m", "view"), { code: "NOT_FOUND" });
  await assert.rejects(requireWorkspacePermission("new", "org:team", "view"), { code: "FORBIDDEN" });
  // Meeting links are scoped independently of the selected workspace; only
  // current members are offered recovery, and the original query still fails
  // until the workspace selection is changed.
  assert.deepEqual(await resolveMeetingLinkWorkspace("alice", "org:team", "m"),
    { status: "switch", workspaceId: "personal:alice", workspaceName: "Personal" });
  assert.deepEqual(await resolveMeetingLinkWorkspace("bob", "personal:bob", "shared-m"),
    { status: "switch", workspaceId: "org:team", workspaceName: "Team" });
  assert.deepEqual(await resolveMeetingLinkWorkspace("alice", "personal:alice", "m"), { status: "ready" });
  for (const id of ["shared-m", "missing"]) {
    await assert.rejects(resolveMeetingLinkWorkspace("new", "personal:new", id), { code: "NOT_FOUND", message: "Meeting not found" });
  }
  await pg.exec("DELETE FROM workspace_members WHERE workspace_id='org:team' AND user_id='charlie'");
  await assert.rejects(requireMeetingPermission("charlie", "org:team", "shared-m", "join"), { code: "FORBIDDEN" });
  await assert.rejects(resolveMeetingLinkWorkspace("charlie", "personal:charlie", "shared-m"), { code: "NOT_FOUND" });
  await ensurePersonalWorkspace("new");
  assert.equal((await requireWorkspacePermission("new", "personal:new", "delete")).role, "owner");
  assert.equal(hasWorkspacePermission("viewer", "join"), false);
  // Exercise the actual HTTP route, not only the role matrix. Invalid or
  // cross-tenant requests must fail before the signed URL/provider path.
  let actor = "bob";
  let providerCalls = 0;
  const mocks = {
    "@/lib/auth": { auth: { api: { getSession: async () => ({ user: { id: actor } }) } } },
    "@/modules/meetings/server/media-access-service": {
      authorizeMediaDownload: async () => { providerCalls++; throw new Error("Unexpected provider call"); },
      extractRequestContext: () => ({}),
      refreshStreamProviderUrl: async () => null,
    },
  };
  for (const [path, exports] of Object.entries(mocks)) {
    const id = load.resolve(path);
    const old = load.cache[id];
    load.cache[id] = Object.assign(new Module(id), { loaded: true, exports });
    t.after(() => { if (old) load.cache[id] = old; else delete load.cache[id]; });
  }
  const { GET } = load("@/app/api/meetings/[meetingId]/media/[asset]/route") as typeof import("@/app/api/meetings/[meetingId]/media/[asset]/route");
  const download = (meetingId: string, workspace: string) => GET(
    new NextRequest("https://example.com/api/meetings/" + meetingId + "/media/recording?download=1", {
      headers: { cookie: "integra-workspace=" + encodeURIComponent(workspace) },
    }), { params: Promise.resolve({ meetingId, asset: "recording" }) }
  );
  assert.equal((await download("shared-m", "org:team")).status, 403);
  actor = "new";
  assert.equal((await download("shared-m", "org:team")).status, 403);
  actor = "alice";
  assert.equal((await download("m", "org:team")).status, 403);
  assert.equal(providerCalls, 0);
  const headersKey = load.resolve("next/headers");
  const originalHeaders = load.cache[headersKey];
  let selected = "org:team";
  load.cache[headersKey] = Object.assign(new Module(headersKey), { loaded: true, exports: {
    headers: async () => new Headers(),
    cookies: async () => ({
      get: () => ({ value: selected }),
      set: (name: string, id: string) => { assert.equal(name, "integra-workspace"); selected = id; },
    }),
  } });
  t.after(() => { if (originalHeaders) load.cache[headersKey] = originalHeaders; else delete load.cache[headersKey]; });
  const { createTRPCRouter, workspaceProcedure } = load("@/trpc/init") as typeof import("@/trpc/init");
  const guardedRouter = createTRPCRouter({
    view: workspaceProcedure("view").query(({ ctx }) => ctx.workspace.id),
    join: workspaceProcedure("join").mutation(({ ctx }) => ctx.workspace.id),
    manage: workspaceProcedure("manage").mutation(({ ctx }) => ctx.workspace.id),
    export: workspaceProcedure("export").mutation(({ ctx }) => ctx.workspace.id),
  });
  const caller = guardedRouter.createCaller({});
  const { workspacesRouter } = load("../procedures") as typeof import("../procedures");
  const workspaceCaller = workspacesRouter.createCaller({});
  actor = "alice";
  assert.equal(selected, "org:team");
  await workspaceCaller.select({ id: "personal:alice" });
  assert.equal(selected, "personal:alice");
  assert.deepEqual(await resolveMeetingLinkWorkspace("alice", selected, "m"), { status: "ready" });
  actor = "charlie";
  await assert.rejects(workspaceCaller.select({ id: "org:team" }), { code: "FORBIDDEN" });
  assert.equal(selected, "personal:alice");
  selected = "org:team";
  actor = "bob";
  assert.equal(await caller.view(), "org:team");
  await assert.rejects(caller.join(), { code: "FORBIDDEN" });
  await assert.rejects(caller.manage(), { code: "FORBIDDEN" });
  await assert.rejects(caller.export(), { code: "FORBIDDEN" });
  actor = "new";
  await assert.rejects(caller.view(), { code: "FORBIDDEN" });
  selected = "personal:new";
  assert.equal(await caller.view(), "personal:new");
  // Add the rest of the current resource columns, then exercise real routers.
  await pg.exec(`
    ALTER TABLE agents ADD COLUMN name text NOT NULL DEFAULT 'Agent',
      ADD COLUMN instructions text NOT NULL DEFAULT 'Help', ADD COLUMN voice text NOT NULL DEFAULT 'alloy',
      ADD COLUMN created_at timestamp NOT NULL DEFAULT now(), ADD COLUMN updated_at timestamp NOT NULL DEFAULT now();
    CREATE TYPE meeting_status AS ENUM ('upcoming','active','completed','processing','cancelled');
    ALTER TABLE meetings ALTER COLUMN status TYPE meeting_status USING status::meeting_status;
    ALTER TABLE meetings ADD COLUMN name text NOT NULL DEFAULT 'Meeting', ADD COLUMN agenda text,
      ADD COLUMN started_at timestamp, ADD COLUMN ended_at timestamp,
      ADD COLUMN transcript_url text, ADD COLUMN recording_url text, ADD COLUMN summary text,
      ADD COLUMN created_at timestamp NOT NULL DEFAULT now(), ADD COLUMN updated_at timestamp NOT NULL DEFAULT now(),
      ADD COLUMN legal_hold boolean NOT NULL DEFAULT false, ADD COLUMN legal_hold_reason text,
      ADD COLUMN legal_hold_set_at timestamp, ADD COLUMN transcript_purged_at timestamp,
      ADD COLUMN recording_purged_at timestamp, ADD COLUMN redacted_at timestamp, ADD COLUMN reminder_sent_at timestamp;
    INSERT INTO workspace_members VALUES ('org:team','charlie','member');
  `);
  const services = {
    "@/lib/stream-video": { streamVideo: { video: { call: () => ({ create: async () => {}, delete: async () => {} }) }, upsertUsers: async () => {} } },
    "@/lib/stream-chat": {},
    "@/lib/avatar": { generateAvatarUri: () => "" },
    "@/inngest/client": {},
    "@/modules/webhooks/server/emit": { emitMeetingWebhookEvent: async () => {}, buildMeetingWebhookIdempotencyKey: () => "test" },
    "@/modules/meetings/server/media-access-service": { authorizeMediaDownload: async () => { throw new Error("not expected"); }, extractRequestContext: () => ({}) },
  };
  for (const [path, exports] of Object.entries(services)) {
    const id = load.resolve(path);
    const old = load.cache[id];
    load.cache[id] = Object.assign(new Module(id), { loaded: true, exports });
    t.after(() => { if (old) load.cache[id] = old; else delete load.cache[id]; });
  }
  const agentCaller = (load("@/modules/agents/server/procedures") as typeof import("@/modules/agents/server/procedures")).agentsRouter.createCaller({});
  const meetingCaller = (load("@/modules/meetings/server/procedures") as typeof import("@/modules/meetings/server/procedures")).meetingsRouter.createCaller({});
  selected = "org:team";
  actor = "bob";
  assert.deepEqual((await agentCaller.getMany({})).items.map(row => row.id), ["shared-a"]);
  await assert.rejects(agentCaller.create({ name: "Blocked", instructions: "Help" }), { code: "FORBIDDEN" });
  await assert.rejects(meetingCaller.create({ name: "Blocked", agentId: "shared-a" }), { code: "FORBIDDEN" });
  actor = "charlie";
  await assert.rejects(meetingCaller.create({ name: "Cross tenant", agentId: "a" }), { code: "NOT_FOUND" });
  const newAgent = await agentCaller.create({ name: "Shared", instructions: "Help" });
  assert.equal(newAgent.workspaceId, "org:team");
  const newMeeting = await meetingCaller.create({ name: "Shared", agentId: newAgent.id });
  assert.equal(newMeeting.workspaceId, "org:team");
  assert.equal(newMeeting.userId, "alice");
  actor = "bob";
  await assert.rejects(meetingCaller.cancel({ id: newMeeting.id }), { code: "FORBIDDEN" });
  actor = "alice";
  selected = "personal:alice";
  assert.deepEqual((await agentCaller.getMany({})).items.map(row => row.id), ["a"]);



  // Existing ON DELETE SET NULL continues to work with composite FK.
  await pg.exec("DELETE FROM agents WHERE id='shared-a'");
  assert.deepEqual((await pg.query("SELECT agent_id FROM meetings WHERE id='shared-m'")).rows, [{ agent_id: null }]);
});
