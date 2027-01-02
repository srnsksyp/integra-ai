import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { getTableName, type Table } from "drizzle-orm";

const VIDEO_KEY = "video-key";
const CHAT_KEY = "chat-key";

const meeting = {
  id: "meeting-1",
  userId: "owner",
  agentId: "agent-1",
  status: "completed",
  name: "Team",
  agenda: null,
  summary: "Private summary",
  transcriptUrl: null,
  redactedAt: null,
};

/** Loads the real route with its services replaced by recorders. */
function loadRoute(t: import("node:test").TestContext) {
  const touched: string[] = [];
  const where: unknown[] = [];
  const rows: Record<string, unknown[]> = {
    meetings: [meeting],
    agents: [{ id: "agent-1", name: "Guide", instructions: "help" }],
    meeting_access_policies: [],
    webhook_events: [{ eventId: "event" }],
    ask_ai_rate_limits: [{ allowed: true }],
  };
  const query = (table: Table) => {
    const name = getTableName(table);
    const chain: Record<string, unknown> = {
      then: (resolve: (value: unknown) => void) => resolve(rows[name] ?? []),
    };
    for (const method of ["values", "set", "returning", "onConflictDoNothing", "onConflictDoUpdate"]) {
      chain[method] = () => chain;
    }
    chain.where = (condition: unknown) => {
      where.push(condition);
      return chain;
    };
    return chain;
  };
  const db = {
    select: () => ({
      from: (table: Table) => {
        touched.push(`read ${getTableName(table)}`);
        return query(table);
      },
    }),
    insert: query,
    update: (table: Table) => {
      touched.push(`update ${getTableName(table)}`);
      return query(table);
    },
    delete: query,
  };
  const channel = {
    state: { messages: [{ id: "m0", text: "injected", user: { id: "stranger" } }] },
    watch: async () => touched.push("read chat"),
    sendMessage: async () => touched.push("reply"),
  };
  const prompts: unknown[] = [];
  class OpenAI {
    chat = {
      completions: {
        create: async (request: unknown) => {
          prompts.push(request);
          return { choices: [{ message: { content: "answer" } }] };
        },
      },
    };
  }

  const load = createRequire(__filename);
  const services: Record<string, object> = {
    "@/db": { db },
    "@/lib/stream-video": {
      streamVideo: { verifyWebhook: (_: string, signature: string) => signature === "video" },
    },
    "@/lib/stream-chat": {
      streamChat: {
        channel: () => channel,
        upsertUser: async () => {},
        verifyWebhook: (_: string, signature: string) => signature === "chat",
      },
    },
    "@/inngest/client": { inngest: { send: async () => {} } },
    "@/lib/avatar": { generateAvatarUri: () => "" },
    "@/modules/webhooks/server/emit": { emitMeetingWebhookEvent: async () => {} },
    "@/modules/retention/server/webhook-guard": {},
    openai: { __esModule: true, default: OpenAI },
  };
  const route = load.resolve("../route");
  delete load.cache[route];
  for (const [path, exports] of Object.entries(services)) {
    const key = load.resolve(path);
    const original = load.cache[key];
    load.cache[key] = Object.assign(new Module(key), { loaded: true, exports });
    t.after(() => {
      if (original) load.cache[key] = original;
      else delete load.cache[key];
    });
  }
  process.env.NEXT_PUBLIC_STREAM_VIDEO_API_KEY = VIDEO_KEY;
  process.env.NEXT_PUBLIC_STREAM_CHAT_API_KEY = CHAT_KEY;

  const { POST } = load("../route");
  // By default each event arrives from the Stream app that would send it.
  const deliver = (body: { type: string; [field: string]: unknown }, key?: string, signature?: string) => {
    const app = body.type.startsWith("call.") ? "video" : "chat";
    return POST(
      new Request("http://localhost/api/webhook", {
        method: "POST",
        headers: {
          "x-signature": signature ?? app,
          "x-api-key": key ?? (app === "video" ? VIDEO_KEY : CHAT_KEY),
        },
        body: JSON.stringify(body),
      })
    ) as Promise<Response>;
  };

  return { deliver, touched, prompts };
}

const question = (userId: string, channelType = "messaging") => ({
  type: "message.new",
  channel_type: channelType,
  channel_id: meeting.id,
  user: { id: userId },
  message: { id: `${userId}-${channelType}`, text: "What was decided?" },
});

test("only the owner's question reaches the transcript, chat or OpenAI", async (t) => {
  const app = loadRoute(t);

  await app.deliver(question("stranger"));
  await app.deliver(question("owner", "livestream"));

  assert.equal(app.prompts.length, 0);
  assert.deepEqual(app.touched, ["read meetings"]);

  await app.deliver(question("owner"));

  assert.equal(app.prompts.length, 1);
  assert.ok(app.touched.includes("reply"));
  assert.doesNotMatch(JSON.stringify(app.prompts), /injected/);
});

for (const type of ["call.session_started", "call.session_ended"]) {
  test(`${type} trusts the call ID, not custom data`, async (t) => {
    const app = loadRoute(t);

    for (const call_cid of ["livestream:meeting-1", undefined]) {
      const response = await app.deliver({
        type,
        call_cid,
        call: { custom: { meetingId: meeting.id } },
        created_at: String(call_cid),
      });
      assert.equal(response.status, 400);
    }

    assert.deepEqual(app.touched, []);
  });
}

test("each Stream app's key, signature and events must match", async (t) => {
  const app = loadRoute(t);
  const status = async (body: { type: string }, key: string, signature: string) =>
    (await app.deliver(body, key, signature)).status;

  assert.equal(await status(question("owner"), "unknown", "chat"), 401);
  assert.equal(await status(question("owner"), CHAT_KEY, "video"), 401);
  assert.equal(await status(question("owner"), VIDEO_KEY, "chat"), 401);

  // Correctly signed, but the wrong product for the event.
  const crossed = await app.deliver(question("owner"), VIDEO_KEY, "video");
  assert.deepEqual(await crossed.json(), { status: "ignored" });

  assert.deepEqual(app.touched, []);
});
