import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";
import { initTRPC } from "@trpc/server";
import { drizzle } from "drizzle-orm/pg-proxy";

test("the agent list counts only the signed-in user's meetings", async (t) => {
  const queries: { sql: string; params: unknown[] }[] = [];
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params });
    return { rows: sql.startsWith("select count(*)") ? [[0]] : [] };
  });
  const rpc = initTRPC.create();
  const load = createRequire(__filename);
  const services = {
    "@/db": { db },
    "@/trpc/init": { createTRPCRouter: rpc.router, protectedProcedure: rpc.procedure },
    "@/lib/stream-video": {},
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

  const caller = load("@/modules/agents/server/procedures").agentsRouter.createCaller({
    auth: { user: { id: "owner" } },
  });
  await caller.getMany({ page: 1, pageSize: 10 });

  const [list] = queries;
  assert.match(list.sql, /select count\(\*\) from "meetings" where \(.*"user_id" = \$1\)/);
  assert.equal(list.params[0], "owner");
});

test("the request context carries no placeholder user", () => {
  assert.doesNotMatch(readFileSync("src/trpc/init.ts", "utf8"), /user_123|userId:/);
});
