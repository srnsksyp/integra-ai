import assert from "node:assert/strict";
import test from "node:test";
import Module, { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

test("password signup remains usable after workspace provisioning fails, and first access repairs it", async (t) => {
  // Real auth adapter and workspace transaction, exclusively against an
  // ephemeral PostgreSQL-compatible database and synthetic account.
  const pg = new PGlite();
  t.after(() => pg.close());
  const environment = {
    BETTER_AUTH_URL: "http://localhost:3000",
    BETTER_AUTH_SECRET: "local-test-only-signup-recovery-secret-38c077b3",
    GOOGLE_CLIENT_ID: "",
    GOOGLE_CLIENT_SECRET: "",
    GITHUB_CLIENT_ID: "",
    GITHUB_CLIENT_SECRET: "",
    RESEND_API_KEY: "",
  };
  for (const [key, value] of Object.entries(environment)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  await pg.exec(`
    CREATE TABLE "user" (id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE, email_verified boolean NOT NULL, image text, created_at timestamp NOT NULL, updated_at timestamp NOT NULL);
    CREATE TABLE "session" (id text PRIMARY KEY, expires_at timestamp NOT NULL, token text UNIQUE NOT NULL, created_at timestamp NOT NULL, updated_at timestamp NOT NULL, ip_address text, user_agent text, user_id text NOT NULL REFERENCES "user"(id));
    CREATE TABLE "account" (id text PRIMARY KEY, account_id text NOT NULL, provider_id text NOT NULL, user_id text NOT NULL REFERENCES "user"(id), access_token text, refresh_token text, id_token text, access_token_expires_at timestamp, refresh_token_expires_at timestamp, scope text, password text, created_at timestamp NOT NULL, updated_at timestamp NOT NULL);
    CREATE TABLE "verification" (id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL, expires_at timestamp NOT NULL, created_at timestamp, updated_at timestamp);
    CREATE TABLE agents (id text PRIMARY KEY, user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE);
    CREATE TABLE meeting_series (id text PRIMARY KEY, user_id text NOT NULL REFERENCES "user"(id), agent_id text REFERENCES agents(id));
    CREATE TABLE meetings (id text PRIMARY KEY, user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, agent_id text REFERENCES agents(id) ON DELETE SET NULL, series_id text REFERENCES meeting_series(id), status text NOT NULL);
  `);
  await pg.exec("ALTER TABLE meeting_series ADD COLUMN status text NOT NULL DEFAULT 'active'");
  await pg.exec(readFileSync("drizzle/0010_auth_rate_limit.sql", "utf8"));
  await pg.exec(readFileSync("drizzle/0014_organization_workspaces.sql", "utf8"));
  await pg.exec(`
    CREATE FUNCTION test_provisioning_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic provisioning failure'; END; $$;
    CREATE TRIGGER test_workspace_failure BEFORE INSERT ON workspaces
    FOR EACH ROW EXECUTE FUNCTION test_provisioning_failure();
  `);

  const load = createRequire(__filename);
  const path = load.resolve("@/db");
  const previous = load.cache[path];
  load.cache[path] = Object.assign(new Module(path), { loaded: true, exports: { db: drizzle(pg) } });
  t.after(() => { if (previous) load.cache[path] = previous; else delete load.cache[path]; });
  const { auth } = load("@/lib/auth") as typeof import("@/lib/auth");
  const { personalWorkspaceId, requireWorkspacePermission } = load("../access") as typeof import("../access");
  const email = "signup-recovery@example.test";
  const password = "Test-only-password-421!";
  const signup = await auth.api.signUpEmail({ body: { email, password, name: "Synthetic Test User" } });
  assert.ok(signup.user.id);
  assert.equal((await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM account WHERE user_id = $1 AND provider_id = 'credential' AND password IS NOT NULL", [signup.user.id])).rows[0].n, 1);
  assert.equal((await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM workspaces")).rows[0].n, 0);

  const signin = await auth.api.signInEmail({ body: { email, password } });
  assert.equal(signin.user.id, signup.user.id);
  await pg.exec("DROP TRIGGER test_workspace_failure ON workspaces");
  assert.equal((await requireWorkspacePermission(signup.user.id, personalWorkspaceId(signup.user.id), "view")).role, "owner");
  assert.equal((await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM workspace_members")).rows[0].n, 1);
});
