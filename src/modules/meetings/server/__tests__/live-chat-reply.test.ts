import assert from "node:assert/strict";
import { test } from "node:test";
import { processLiveChatReply, type LiveChatContext } from "../live-chat-reply";
import { permitsLiveChat, hasPrivateLiveChatGrants, canOpenCallView } from "../live-chat-access";

const agent: LiveChatContext = {
  agentId: "agent", agentName: "Agent", instructions: "Contact agent@example.com",
  meetingName: "Meeting owner@example.com", agenda: "Phone: +1 555 123 4567",
};
const input = { meetingId: "meeting", messageId: "message", text: "Email guest@example.com" };

function harness(decision: "allow" | "notify" | "skip" = "allow") {
  const claims = new Set<string>();
  const calls: { role: "system" | "user"; content: string }[][] = [];
  const replies: string[] = [];
  const reservations: string[] = [];
  let context: LiveChatContext | null = agent;
  const deps = {
    authorize: async () => context,
    reserve: async (key: string) => { reservations.push(key); return decision; },
    claim: async (key: string) => {
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    },
    generate: async (messages: typeof calls[number]) => { calls.push(messages); return "Reply to guest@example.com"; },
    send: async (_context: LiveChatContext, text: string) => { replies.push(text); },
  };
  return { deps, calls, replies, reservations, revoke: () => { context = null; } };
}

test("redacts user input, agent instructions, name and agenda before OpenAI; redacts replies", async () => {
  const h = harness();
  assert.equal(await processLiveChatReply(input, h.deps), "sent");
  assert.equal(h.calls.length, 1);
  const prompt = h.calls[0].map((item) => item.content).join(" ");
  assert.doesNotMatch(prompt, /guest@example.com|agent@example.com|owner@example.com|555 123 4567/);
  assert.match(prompt, /REDACTED_EMAIL/);
  assert.match(h.replies[0], /REDACTED_EMAIL/);
});

test("rate limiting skips paid generation; notice is sent at most once", async () => {
  const skip = harness("skip");
  await processLiveChatReply(input, skip.deps);
  assert.equal(skip.calls.length, 0);
  assert.equal(skip.replies.length, 0);
  const notify = harness("notify");
  await processLiveChatReply(input, notify.deps);
  await processLiveChatReply(input, notify.deps);
  assert.equal(notify.calls.length, 0);
  assert.equal(notify.replies.length, 1);
  assert.match(notify.replies[0], /limit/);
});

test("duplicate message deliveries and send failure never invoke OpenAI twice", async () => {
  const h = harness();
  await Promise.all([processLiveChatReply(input, h.deps), processLiveChatReply(input, h.deps)]);
  assert.equal(h.calls.length, 1);
  assert.equal(h.replies.length, 1);
  const failed = harness();
  failed.deps.send = async () => { throw new Error("send failed"); };
  await assert.rejects(processLiveChatReply(input, failed.deps));
  assert.equal(await processLiveChatReply(input, failed.deps), "duplicate");
  assert.equal(failed.calls.length, 1);
});

test("inactive or revoked participants do not reserve or generate; recheck prevents sending after revocation", async () => {
  const h = harness();
  h.revoke();
  assert.equal(await processLiveChatReply(input, h.deps), "skipped");
  assert.equal(h.reservations.length, 0);
  assert.equal(h.calls.length, 0);
  const revoked = harness();
  revoked.deps.generate = async () => { revoked.revoke(); return "reply"; };
  assert.equal(await processLiveChatReply(input, revoked.deps), "skipped");
  assert.equal(revoked.replies.length, 0);
});

test("revoked, restricted, purged, inactive and pending-deletion meetings fail closed", () => {
  const meeting = { status: "active", agentId: "agent", redactedAt: null, transcriptPurgedAt: null, recordingPurgedAt: null };
  assert.equal(permitsLiveChat(meeting, null, []), true);
  assert.equal(permitsLiveChat({ ...meeting, status: "completed" }, null, []), false);
  assert.equal(permitsLiveChat({ ...meeting, redactedAt: new Date() }, null, []), false);
  assert.equal(permitsLiveChat({ ...meeting, transcriptPurgedAt: new Date() }, null, []), false);
  assert.equal(permitsLiveChat(meeting, { revokedAt: new Date() }, []), false);
  assert.equal(permitsLiveChat(meeting, { allowTranscript: false }, []), false);
  assert.equal(permitsLiveChat(meeting, { allowRecording: false }, []), false);
  assert.equal(permitsLiveChat(meeting, null, ["meeting"]), false);
});

test("member-only grants require read/send and reject broad or elevated client permissions", () => {
  const privateGrants = { user: [], guest: [], channel_member: ["read-channel", "create-message"] };
  assert.equal(hasPrivateLiveChatGrants(privateGrants), true);
  assert.equal(hasPrivateLiveChatGrants({ ...privateGrants, user: ["read-channel"] }), false);
  assert.equal(hasPrivateLiveChatGrants({ ...privateGrants, channel_member: ["read-channel"] }), false);
  assert.equal(hasPrivateLiveChatGrants({ ...privateGrants, channel_member: [...privateGrants.channel_member, "update-channel"] }), false);
  assert.equal(hasPrivateLiveChatGrants(undefined), false);
});

test("call details permit invited or current participants without exposing another meeting", () => {
  const meeting = { userId: "owner", status: "active", agentId: "agent" };
  assert.equal(canOpenCallView(meeting, "guest", [{ user_id: "guest" }], []), true);
  assert.equal(canOpenCallView(meeting, "guest", [], [{ user: { id: "guest" } }]), true);
  assert.equal(canOpenCallView(meeting, "guest", [{ user_id: "another" }], [{ user: { id: "another" } }]), false);
  assert.equal(canOpenCallView({ ...meeting, status: "completed" }, "guest", [{ user_id: "guest" }], []), false);
});
