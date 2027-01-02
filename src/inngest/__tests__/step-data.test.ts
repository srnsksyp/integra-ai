import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { getTableName, type Table } from "drizzle-orm";

const TRANSCRIPT_URL = "https://ohio.stream-io-cdn.com/t.jsonl?signature=SIGNED";

test("step results hold no email addresses, signed URLs or unredacted text", async (t) => {
  const rows: Record<string, unknown[]> = {
    meetings: [
      { id: "m", userId: "u", name: "Sync", agenda: null, transcriptUrl: TRANSCRIPT_URL,
        recordingUrl: "https://ohio.stream-io-cdn.com/r.mp4?signature=SIGNED", summary: "done" },
    ],
    user: [{ id: "u", name: "Owner", email: "owner@example.com" }],
    agents: [],
  };
  const query = (name: string) => {
    let fields: string[] | undefined;
    const result = () =>
      (rows[name] ?? []).map((row) =>
        fields
          ? Object.fromEntries(fields.map((key) => [key, (row as Record<string, unknown>)[key]]))
          : row
      );
    const chain: Record<string, unknown> = {
      then: (resolve: (value: unknown) => void) => resolve(result()),
    };
    for (const method of ["where", "set", "values", "orderBy", "limit", "innerJoin", "onConflictDoNothing"]) {
      chain[method] = () => chain;
    }
    chain.returning = (selection?: object) => {
      fields = selection && Object.keys(selection);
      return chain;
    };
    return Object.assign(chain, {
      pick: (selection?: object) => {
        fields = selection && Object.keys(selection);
        return chain;
      },
    });
  };
  const db = {
    select: (selection?: object) => ({
      from: (table: Table) => query(getTableName(table)).pick(selection),
    }),
    update: (table: Table) => query(getTableName(table)),
    insert: (table: Table) => query(getTableName(table)),
  };

  const load = createRequire(__filename);
  const services = {
    "@/db": { db },
    "@inngest/agent-kit": {
      openai: () => ({}),
      createAgent: () => ({
        run: async () => ({ output: [{ type: "text", role: "assistant", content: "Summary" }] }),
      }),
    },
    "@/lib/stream-video": {},
    "@/lib/stream-chat": {},
    "@/lib/avatar": {},
    "@/lib/email": {
      buildMeetingSummaryEmail: () => ({}),
      sendEmail: async () => ({ ok: true, provider: "console" }),
    },
    "@/modules/webhooks/server/emit": { emitMeetingWebhookEvent: async () => {} },
    "@/modules/notifications/server/procedures": {
      getEmailNotificationPreferencesForUser: async () => ({ enabled: true, meetingSummariesEnabled: true }),
    },
    "@/modules/retention/server/pii-redaction-preferences": {
      getPiiRedactionEnabledForUser: async () => true,
    },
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
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async () =>
    new Response(
      JSON.stringify({ speaker_id: "u", type: "speech", text: "Mail me at secret@example.com", start_ts: 0, stop_ts: 1 })
    )
  );

  const stored: Record<string, unknown> = {};
  const step = {
    run: async (id: string, work: () => Promise<unknown>) => {
      const value = await work();
      stored[id] = value;
      return value;
    },
  };
  const { meetingsProcessing } = load("@/inngest/functions");
  await meetingsProcessing.fn({ event: { data: { meetingId: "m" } }, step });

  const persisted = JSON.stringify(stored);
  assert.ok(stored["load-transcript"], "the transcript step ran");
  assert.ok(stored["send-summary-email-notification"], "the run reached the email step");
  assert.doesNotMatch(persisted, /@example\.com/);
  assert.doesNotMatch(persisted, /SIGNED/);
});
