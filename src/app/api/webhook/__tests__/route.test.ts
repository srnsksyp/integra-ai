/* eslint-disable @typescript-eslint/no-explicit-any */
import { after,before, mock, test } from "node:test";

const originalEnv = { ...process.env };
after(() => {
  process.env = originalEnv;
});
import assert from "node:assert/strict";

let POST: any
let db: any;
let streamVideo: any;

before(async () => {
  const path = require.resolve("server-only");
  require.cache[path] = { id: path, filename: path, loaded: true, exports: {} } as any;
  
  // fake env values, set before the real modules load
  process.env.DATABASE_URL = "postgresql://u:p@localhost/db";
  process.env.NEXT_PUBLIC_STREAM_VIDEO_API_KEY = "key";
  process.env.STREAM_VIDEO_SECRET_KEY = "secret";
  process.env.NEXT_PUBLIC_STREAM_CHAT_API_KEY = "key";
  process.env.STREAM_CHAT_SECRET_KEY = "secret";
  process.env.OPENAI_API_KEY = "sk-fake";

  ({ db } = await import("@/db"));
  ({ streamVideo } = await import("@/lib/stream-video"));
  ({ POST } = await import("../route"));
});

test("rolls back the meeting when OpenAI connection fails", async () => {
  const meeting = {
    id: "m1",
    agentId: "a1",
    status: "upcoming",
    startedAt: null,
  };
  const agent = { id: "a1", instructions: "help" };
  const selects = [[meeting], [agent]];
  const updates: any[] = [];

  mock.method(db, "insert", () => ({
    values: () => ({
      onConflictDoNothing: () => ({
        returning: async () => [{ eventId: "e" }],
      }),
    }),
  }));
  mock.method(db, "delete", () => ({ where: async () => [] }));

  mock.method(db, "select", () => ({
    from: () => ({ where: async () => selects.shift() }),
  }));
  mock.method(db, "update", () => ({
    set: (values: any) => {
      updates.push(values);
      return {
        where: () =>
          Object.assign(Promise.resolve([]), {
            returning: async () => [{ id: "m1" }],
          }),
      };
    },
  }));
  mock.method(streamVideo, "verifyWebhook", () => true);
  mock.method(streamVideo.video, "connectOpenAi", async () => {
    throw new Error("connect failed");
  });

  const req = new Request("http://localhost/api/webhook", {
    method: "POST",
    headers: { "x-signature": "s", "x-api-key": "key" },
    body: JSON.stringify({
      type: "call.session_started",
      call: { custom: { meetingId: "m1" } },
    }),
  });

  await assert.rejects(POST(req), /connect failed/);
  assert.equal(updates.length, 2); // activate, then rollback
  assert.equal(updates[1].status, "upcoming");
assert.equal(updates[1].startedAt, null); 
});


test("disconnects the client and rolls back when updateSession fails", async () => {
  mock.restoreAll();

const meeting = { id: "m1", name: "Test", agenda: null, agentId: "a1", status: "upcoming", startedAt: null };  const agent = { id: "a1", instructions: "help" };
  const selects = [[meeting], [agent]];
  const updates: any[] = [];
  const disconnect = mock.fn();

  mock.method(db, "insert", () => ({
    values: () => ({
      onConflictDoNothing: () => ({ returning: async () => [{ eventId: "e" }] }),
    }),
  }));
  mock.method(db, "delete", () => ({ where: async () => [] }));
  mock.method(db, "select", () => ({
    from: () => ({ where: async () => selects.shift() }),
  }));
  mock.method(db, "update", () => ({
    set: (values: any) => {
      updates.push(values);
      return {
        where: () =>
          Object.assign(Promise.resolve([]), {
            returning: async () => [{ id: "m1" }],
          }),
      };
    },
  }));
  mock.method(streamVideo, "verifyWebhook", () => true);
  mock.method(streamVideo.video, "connectOpenAi", async () => ({
    updateSession: async () => {
      throw new Error("update failed");
    },
    disconnect,
  }));

  const req = new Request("http://localhost/api/webhook", {
    method: "POST",
    headers: { "x-signature": "s", "x-api-key": "key" },
    body: JSON.stringify({
      type: "call.session_started",
      call: { custom: { meetingId: "m1" } },
    }),
  });

  await assert.rejects(POST(req), /update failed/);
  assert.equal(disconnect.mock.callCount(), 1);
  assert.equal(updates[1].status, "upcoming");
assert.equal(updates[1].startedAt, null); 
});

function setup({ agentRows = [{ id: "a1", instructions: "help" }] as any[], claimed = true } = {}) {
  mock.restoreAll();
  const meeting = { id: "m1", name: "Test", agenda: null, agentId: "a1", status: "upcoming", startedAt: null };
  const selects: any[] = [[meeting], agentRows];
  const updates: any[] = [];
  const disconnect = mock.fn();
  mock.method(db, "insert", () => ({ values: () => ({ onConflictDoNothing: () => ({ returning: async () => (claimed ? [{ eventId: "e" }] : []) }) }) }));
  mock.method(db, "delete", () => ({ where: async () => [] }));
  mock.method(db, "select", () => ({ from: () => ({ where: async () => selects.shift() }) }));
  mock.method(db, "update", () => ({ set: (values: any) => { updates.push(values); return { where: () => Object.assign(Promise.resolve([]), { returning: async () => [{ id: "m1" }] }) }; } }));
  mock.method(streamVideo, "verifyWebhook", () => true);
  const connect = mock.method(streamVideo.video, "connectOpenAi", async () => ({ updateSession: async () => {}, disconnect }));
  const req = new Request("http://localhost/api/webhook", {
    method: "POST",
    headers: { "x-signature": "s", "x-api-key": "key" },
    body: JSON.stringify({ type: "call.session_started", call: { custom: { meetingId: "m1" } } }),
  });
  return { req, updates, disconnect, connect };
}

test("activates the meeting on success", async () => {
  const { req, updates, disconnect, connect } = setup();
  const res = await POST(req);
  assert.equal(res.status, 200);
  assert.equal(connect.mock.callCount(), 1);
  assert.equal(disconnect.mock.callCount(), 0);
  assert.deepEqual(updates.map((u) => u.status), ["active"]);
});

test("returns 404 and does not activate when the agent is missing", async () => {
  const { req, updates, connect } = setup({ agentRows: [] });
  const res = await POST(req);
  assert.equal(res.status, 404);
  assert.equal(updates.length, 0);
  assert.equal(connect.mock.callCount(), 0);
});

test("ignores a repeated delivery", async () => {
  const { req, updates, connect } = setup({ claimed: false });
  const res = await POST(req);
  assert.deepEqual(await res.json(), { status: "duplicate" });
  assert.equal(updates.length, 0);
  assert.equal(connect.mock.callCount(), 0);
});