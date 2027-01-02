import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";
import { initTRPC } from "@trpc/server";
import { getTableName, type Table } from "drizzle-orm";

test("editing a series removes the Stream resources of the meetings it deletes", async (t) => {
  const series = {
    id: "series-1",
    userId: "owner",
    agentId: "agent-1",
    name: "Weekly",
    agenda: null,
    recurrence: "weekly",
    recurrenceDay: 1,
    timezone: "UTC",
    startsAt: new Date("2027-01-01T10:00:00Z"),
    endsAt: new Date("2027-01-02T00:00:00Z"),
  };
  const query = (rows: unknown[]) => {
    const chain: Record<string, unknown> = {
      then: (resolve: (value: unknown) => void) => resolve(rows),
    };
    for (const method of ["from", "where", "set", "values", "returning", "onConflictDoNothing"]) {
      chain[method] = () => chain;
    }
    return chain;
  };
  const tx = {
    select: () => query([series]),
    update: () => query([series]),
    insert: () => query([]),
    delete: (table: Table) => {
      assert.equal(getTableName(table), "meetings");
      return query([{ id: "old-1" }, { id: "old-2" }]);
    },
  };
  const db = { select: tx.select, transaction: async (run: (t: typeof tx) => unknown) => run(tx) };

  const removed: string[] = [];
  const rpc = initTRPC.create();
  const load = createRequire(__filename);
  const services = {
    "@/db": { db },
    "@/trpc/init": { createTRPCRouter: rpc.router, protectedProcedure: rpc.procedure },
    "@/lib/stream-video": {},
    "@/lib/stream-chat": {},
    "@/lib/avatar": {},
    "@/inngest/client": {},
    "@/modules/retention/server/stream-assets": {
      createStreamAssetDeleter: () => ({
        deleteChatChannel: async (id: string) => removed.push(`chat:${id}`),
        deleteCall: async (id: string) => removed.push(`call:${id}`),
      }),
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

  const caller = load("@/modules/meetings/server/procedures").meetingsRouter.createCaller({
    auth: { user: { id: "owner" } },
  });
  await caller.updateSeriesFuture({ id: series.id, from: "2027-01-03T00:00:00Z" });

  assert.deepEqual(removed, ["chat:old-1", "call:old-1", "chat:old-2", "call:old-2"]);
});
