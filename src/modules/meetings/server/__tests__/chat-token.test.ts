import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { StreamChat } from "stream-chat";
import { initTRPC } from "@trpc/server";

test("chat tokens carry an issued-at time and expire after one hour", async (t) => {
  // A real client signs the token locally; only the network call is stubbed.
  const streamChat = new StreamChat("test-key", "test-secret");
  streamChat.upsertUser = (async () => ({})) as never;
  const channelCalls: unknown[] = [];
  streamChat.channel = ((type: string, id: string, data: object) => ({
    create: async () => {
      channelCalls.push(["create", type, id, data]);
      return { members: [{ user_id: "stranger" }, { user_id: "agent-1" }] };
    },
    addMembers: async (ids: string[]) => channelCalls.push(["add", ids]),
    removeMembers: async (ids: string[]) => channelCalls.push(["remove", ids]),
  })) as never;
  let owned = true;

  const rpc = initTRPC.create();
  const load = createRequire(__filename);
  const services = {
    "@/db": {
      db: {
        select: () => ({
          from: () => ({
            where: async () => (owned ? [{ agentId: "agent-1" }] : []),
          }),
        }),
      },
    },
    "@/trpc/init": {
      createTRPCRouter: rpc.router,
      protectedProcedure: rpc.procedure,
    },
    "@/lib/stream-video": {},
    "@/lib/stream-chat": { streamChat },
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
  const token: string = await caller.generateChatToken({ meetingId: "meeting-1" });
  const payload = JSON.parse(
    Buffer.from(token.split(".")[1], "base64url").toString("utf8")
  );

  assert.equal(payload.user_id, "user-1");
  assert.equal(payload.iat, now - 60);
  assert.equal(payload.exp, now + 3600);
  assert.deepEqual(channelCalls, [
    ["create", "messaging", "meeting-1", { created_by_id: "user-1" }],
    ["add", ["user-1"]],
    ["remove", ["stranger"]],
  ]);

  // Someone else's meeting: no token and no channel.
  owned = false;
  await assert.rejects(caller.generateChatToken({ meetingId: "meeting-2" }), {
    code: "NOT_FOUND",
  });
  assert.equal(channelCalls.length, 3);
});
