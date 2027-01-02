import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { StreamClient } from "@stream-io/node-sdk";
import { initTRPC } from "@trpc/server";

test("video tokens carry a backdated iat and expire after one hour", async (t) => {
  // A real client signs the token locally; only the network call is stubbed.
  const streamVideo = new StreamClient("test-key", "test-secret");
  streamVideo.upsertUsers = (async () => ({})) as never;
  const memberUpdates: unknown[] = [];
  streamVideo.video.call = ((type: string, id: string) => ({
    get: async () => ({ members: [{ user_id: "user-1" }, { user_id: "stranger" }] }),
    updateCallMembers: async (request: object) => {
      memberUpdates.push({ type, id, ...request });
    },
  })) as never;

  const rpc = initTRPC.create();
  const load = createRequire(__filename);
  const services = {
    "@/db": {
      db: {
        select: (fields: Record<string, unknown>) => ({
          from: () => ({
            where: async () =>
              "status" in fields
                ? [{ status: "active", agentId: "agent-1" }]
                : [{ id: "agent-1", name: "Guide" }],
          }),
        }),
      },
    },
    "@/trpc/init": {
      createTRPCRouter: rpc.router,
      protectedProcedure: rpc.procedure,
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

  const caller = load(
    "@/modules/meetings/server/procedures"
  ).meetingsRouter.createCaller({
    auth: { user: { id: "user-1", name: "Test User", image: null } },
  });
  const token: string = await caller.generateToken({ id: "meeting-1" });
  const payload = JSON.parse(
    Buffer.from(token.split(".")[1], "base64url").toString("utf8")
  );

  assert.equal(payload.user_id, "user-1");
  assert.equal(payload.iat, now - 60);
  assert.equal(payload.exp, now + 3600);
  assert.equal(payload.validity_in_seconds, undefined);
  assert.deepEqual(payload.call_cids, ["default:meeting-1"]);
  assert.deepEqual(memberUpdates, [
    {
      type: "default",
      id: "meeting-1",
      update_members: [{ user_id: "user-1" }, { user_id: "agent-1" }],
      remove_members: ["stranger"],
    },
  ]);
});
