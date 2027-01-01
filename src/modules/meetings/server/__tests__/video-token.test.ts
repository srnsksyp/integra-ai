import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { StreamClient } from "@stream-io/node-sdk";
import { initTRPC } from "@trpc/server";

test("video tokens are call scoped and expire after one hour for personal or five minutes for organization workspaces", async (t) => {
  // A real client signs the token locally; only the network call is stubbed.
  const streamVideo = new StreamClient("test-key", "test-secret");
  streamVideo.upsertUsers = (async () => ({})) as never;

  const rpc = initTRPC.create();
  const load = createRequire(__filename);
  let workspace: { id: string; name: string; ownerUserId: string; personalUserId: string | null; role: "owner" } = {
    id: "personal:user-1", name: "Personal", ownerUserId: "user-1", personalUserId: "user-1", role: "owner",
  };
  const services = {
    "@/db": { db: { select: (fields: Record<string, unknown>) => ({
      from: () => {
        const rows = fields.role ? [workspace] :
          [{ id: "meeting-1", userId: "user-1", status: "upcoming" }];
        return { where: async () => rows, innerJoin: () => ({ where: async () => rows }) };
      },
    }) } },
    "@/trpc/init": {
      createTRPCRouter: rpc.router,
      protectedProcedure: rpc.procedure,
      workspaceProcedure: () => rpc.procedure,
    },
    "@/lib/stream-video": { streamVideo },
    "@/lib/stream-chat": {},
    "@/lib/avatar": { generateAvatarUri: () => "" },
    "@/inngest/client": {},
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

  const now = 1_800_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });

  for (const scenario of [
    { id: "personal:user-1", name: "Personal", personalUserId: "user-1", ttl: 3600 },
    { id: "org:team", name: "Team", personalUserId: null, ttl: 300 },
  ]) {
    workspace = { id: scenario.id, name: scenario.name, personalUserId: scenario.personalUserId, ownerUserId: "user-1", role: "owner" };
    const caller = load(
      "@/modules/meetings/server/procedures"
    ).meetingsRouter.createCaller({
      auth: { user: { id: "user-1", name: "Test User", image: null } },
      workspace,
    });
    const token: string = await caller.generateToken({ id: "meeting-1" });
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1], "base64url").toString("utf8")
    );

    assert.equal(payload.user_id, "user-1");
    assert.deepEqual(payload.call_cids, ["default:meeting-1"]);
    assert.equal(payload.iat, now - 60);
    assert.equal(payload.exp, now + scenario.ttl);
    assert.equal(payload.validity_in_seconds, undefined);
  }
});
