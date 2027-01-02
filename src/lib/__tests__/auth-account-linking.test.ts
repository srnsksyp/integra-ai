import assert from "node:assert/strict";
import test from "node:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";

import { createAuthOptions } from "../auth-options";
import type { EmailMessage } from "../email";

const BASE = "http://localhost:3000";
const PASSWORD = "correct-horse-battery";
const VICTIM = "victim@example.com";

function setup() {
  const db: Record<string, Record<string, unknown>[]> = {
    user: [],
    session: [],
    account: [],
    verification: [],
    rateLimit: [],
  };
  const sent: EmailMessage[] = [];
  const auth = betterAuth({
    ...createAuthOptions({
      database: memoryAdapter(db),
      socialProviders: { github: { clientId: "id", clientSecret: "secret" } },
      send: async (message) => {
        sent.push(message);
        return { ok: true, provider: "console" };
      },
      env: { NODE_ENV: "production" },
    }),
    baseURL: BASE,
    secret: "test-secret-that-is-at-least-32-characters",
    rateLimit: { enabled: false },
    logger: { disabled: true },
  });
  const post = (path: string, body: unknown, cookie?: string) =>
    auth.handler(
      new Request(`${BASE}/api/auth${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE,
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      })
    );
  const verificationUrl = () =>
    sent.at(-1)!.text.match(/http\S+verify-email\S+/)![0];
  return { auth, db, sent, post, verificationUrl };
}

const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

/** Runs the real OAuth callback; only GitHub's HTTP responses are faked. */
async function signInWithGithub(
  app: ReturnType<typeof setup>,
  profile: { id: number; email: string; verified: boolean },
  t: { mock: typeof import("node:test").mock }
) {
  const start = await app.post("/sign-in/social", {
    provider: "github",
    callbackURL: "/",
    errorCallbackURL: "/sign-in",
  });
  const { url } = await start.json();
  const state = new URL(url).searchParams.get("state")!;

  const fetchMock = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const target = String(input instanceof Request ? input.url : input);
    const body = target.includes("access_token")
      ? { access_token: "token", token_type: "bearer", scope: "user:email" }
      : target.endsWith("/user/emails")
        ? [{ email: profile.email, primary: true, verified: profile.verified }]
        : { id: profile.id, login: "someone", name: "Someone", email: profile.email };
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
  });
  const response = await app.auth.handler(
    new Request(`${BASE}/api/auth/callback/github?code=abc&state=${state}`, {
      headers: { cookie: cookiesOf(start) },
    })
  );
  fetchMock.mock.restore();
  return response;
}

test("sign-up gives no session until the email is verified", async () => {
  const app = setup();
  const response = await app.post("/sign-up/email", {
    name: "Victim",
    email: VICTIM,
    password: PASSWORD,
  });

  assert.equal(response.status, 200);
  assert.equal(app.db.session.length, 0);
  assert.equal(app.db.user[0].emailVerified, false);
  assert.equal(app.sent.length, 1);

  const signIn = await app.post("/sign-in/email", {
    email: VICTIM,
    password: PASSWORD,
  });
  assert.equal(signIn.status, 403);
  assert.equal((await signIn.json()).code, "EMAIL_NOT_VERIFIED");
  assert.equal(app.db.session.length, 0);

  await app.auth.handler(new Request(app.verificationUrl()));
  assert.equal(app.db.user[0].emailVerified, true);
  assert.equal(app.db.session.length, 0, "the link alone must not sign in");

  const verified = await app.post("/sign-in/email", {
    email: VICTIM,
    password: PASSWORD,
  });
  assert.equal(verified.status, 200);
  assert.equal(app.db.session.length, 1);
});

for (const localVerified of [false, true]) {
  for (const providerVerified of [false, true]) {
    test(`OAuth is not linked by email (local verified: ${localVerified}, provider verified: ${providerVerified})`, async (t) => {
      const app = setup();
      await app.post("/sign-up/email", {
        name: "First",
        email: VICTIM,
        password: PASSWORD,
      });
      app.db.user[0].emailVerified = localVerified;

      const response = await signInWithGithub(
        app,
        { id: 42, email: VICTIM, verified: providerVerified },
        t
      );

      assert.match(response.headers.get("location") ?? "", /error=account.not.linked|error=account_not_linked/);
      assert.equal(app.db.user.length, 1);
      assert.deepEqual(
        app.db.account.map((account) => account.providerId),
        ["credential"]
      );
      assert.equal(app.db.session.length, 0);
    });
  }
}

test("a new OAuth user can still sign up and sign in again", async (t) => {
  const app = setup();
  const profile = { id: 7, email: "new@example.com", verified: true };

  await signInWithGithub(app, profile, t);
  await signInWithGithub(app, profile, t);

  assert.equal(app.db.user.length, 1);
  assert.equal(app.db.account.length, 1);
  assert.equal(app.db.session.length, 2);
});

test("repeated sign-in attempts are rate limited", async () => {
  const db = { user: [], session: [], account: [], verification: [], rateLimit: [] };
  const auth = betterAuth({
    ...createAuthOptions({
      database: memoryAdapter(db),
      socialProviders: {},
      send: async () => ({ ok: true, provider: "console" }),
    }),
    baseURL: BASE,
    secret: "test-secret-that-is-at-least-32-characters",
    logger: { disabled: true },
  });
  const statuses: number[] = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await auth.handler(
      new Request(`${BASE}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE,
          "x-forwarded-for": "203.0.113.7",
        },
        body: JSON.stringify({ email: VICTIM, password: PASSWORD }),
      })
    );
    statuses.push(response.status);
  }

  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
});
