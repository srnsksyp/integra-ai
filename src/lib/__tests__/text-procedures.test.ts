import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { initTRPC } from "@trpc/server";
import { drizzle } from "drizzle-orm/pg-proxy";

test("agent and meeting mutations write normalized text", async (t) => {
  const queries: { sql: string; params: unknown[] }[] = [];
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params });
    // The ownership lookups select either an agent or its upcoming meeting.
    return {
      rows: sql.startsWith("select") ? [["a", "a", "upcoming"]] : [["m"]],
    };
  });
  const rpc = initTRPC.create();
  const calls: { id: string; meetingName: string; meetingId: string }[] = [];
  const streamVideo = {
    video: {
      call: (_type: string, id: string) => ({
        create: ({
          data,
        }: {
          data: { custom: { meetingName: string; meetingId: string } };
        }) => calls.push({ id, ...data.custom }),
        delete: async () => {},
      }),
    },
    upsertUsers: async () => {},
  };

  // Load the real routers without initializing network clients or Next.js auth.
  // node --import tsx --test runs this file in an isolated process.
  const load = createRequire(__filename);
  const services = {
    "@/db": { db },
    "@/trpc/init": {
      createTRPCRouter: rpc.router,
      protectedProcedure: rpc.procedure,
      workspaceProcedure: () => rpc.procedure,
    },
    "@/lib/stream-video": { streamVideo },
    "@/lib/avatar": { generateAvatarUri: () => "" },
    "@/lib/stream-chat": {},
    "@/inngest/client": {},
    "@/inngest/functions": {},
  };
  for (const [path, exports] of Object.entries(services)) {
    const key = load.resolve(path);
    const original = load.cache[key];
    load.cache[key] = Object.assign(new Module(key), { loaded: true, exports });
    t.after(() => {
      if (original) load.cache[key] = original;
      else delete load.cache[key];
    });
  }

  const ctx = { auth: { user: { id: "owner" } }, workspace: { id: "personal:owner", ownerUserId: "owner", personalUserId: "owner", role: "owner" } };
  const meetings = load(
    "@/modules/meetings/server/procedures",
  ).meetingsRouter.createCaller(ctx);
  const agents = load(
    "@/modules/agents/server/procedures",
  ).agentsRouter.createCaller(ctx);
  const meeting = {
    id: "m",
    name: " Team ",
    agentId: "a",
    scheduledAt: "2027-01-01T12:00:00Z",
  };
  const agent = { id: "a", name: " Guide ", instructions: " Help\n  Now " };
  for (const method of ["create", "update"]) {
    const before = queries.length;
    await assert.rejects(agents[method]({ ...agent, instructions: " " }), {
      code: "BAD_REQUEST",
    });
    await assert.rejects(
      agents[method]({ ...agent, name: "x".repeat(101) }),
      { code: "BAD_REQUEST" },
    );
    await assert.rejects(
      agents[method]({ ...agent, instructions: "x".repeat(4001) }),
      { code: "BAD_REQUEST" },
    );
    await assert.rejects(meetings[method]({ ...meeting, name: " " }), {
      code: "BAD_REQUEST",
    });
    await assert.rejects(
      meetings[method]({ ...meeting, name: "x".repeat(201) }),
      { code: "BAD_REQUEST" },
    );
    await assert.rejects(
      meetings[method]({ ...meeting, agenda: "x".repeat(4001) }),
      { code: "BAD_REQUEST" },
    );
    assert.equal(queries.length, before);

    await agents[method](agent);
    const write = queries.at(-1)!;
    assert.ok(write.params.includes("Guide"));
    assert.ok(write.params.includes("Help\n  Now"));

    for (const agenda of [
      undefined,
      null,
      "  ",
      " Topic ",
      " " + "A".repeat(4000),
    ]) {
      const start = queries.length;
      await meetings[method]({ ...meeting, agenda });
      const writes = queries
        .slice(start)
        .filter((q) => /^(insert|update)/.test(q.sql));
      assert.equal(writes.length, 1);
      const { sql, params } = writes[0];
      assert.ok(params.includes("Team"));
      if (method === "create") {
        const call = calls.at(-1)!;
        assert.equal(call.meetingName, "Team");
        assert.equal(call.id, call.meetingId);
        assert.ok(params.includes(call.id));
        assert.ok(params.includes(meeting.scheduledAt));
        assert.equal(params[2], agenda?.trim() || null);
      } else if (agenda === undefined) {
        assert.doesNotMatch(sql.split(" where ")[0], /"agenda"/);
      } else {
        assert.equal(params[1], agenda?.trim() || null);
      }
    }
  }
});
