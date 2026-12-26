# Testing Guide

This guide describes the test tools and tests currently present in Integra.AI,
then gives contributors a practical way to choose a test tier for meeting
flows. Test and CI claims below are based on the repository's current files:
`package.json`, the `src/**/__tests__` files, and `.github/workflows/ci.yml`.

## 1. Test tiers

| Tier | What it checks | Use it when | Current repository support |
|---|---|---|---|
| Unit | A focused function, schema, or decision using deterministic inputs and no real network or database | Start here for validation rules, formatting, mapping, idempotency helpers, and edge cases | Implemented with Node's built-in test runner; tests exist under `src/**/__tests__` |
| Integration | Several application boundaries working together, such as a tRPC procedure with a test database or a webhook handler with provider clients substituted | Use it when correctness depends on persistence, auth, routing, or coordination between modules | No dedicated database fixture, service harness, or integration-test suite is currently configured |
| Browser / end-to-end | A user journey through the running web app and browser, potentially crossing the API, database, and providers | Use it for UI behavior and a critical user-visible flow that unit tests cannot establish | No Playwright/Cypress dependency, browser-test configuration, or browser suite is currently present |

Prefer unit tests for ordinary logic because they are fast and do not need
provider credentials. Add integration coverage when a change depends on how
application boundaries interact. Use browser E2E only when browser behavior
itself is part of what must be verified; do not describe a mocked unit test as
an end-to-end test.

The middle and browser tiers are guidance for future coverage, not capabilities
that contributors can currently run using a configured repository test
harness. Do not claim those tiers ran unless you separately set up and document
the required infrastructure.

## 2. Test stack and layout

Integra.AI does not use Jest, Vitest, or Playwright. TypeScript tests use tools
already present in the repository:

| Tool | Where it comes from | What it does |
|---|---|---|
| `node:test` | Built into Node.js | `describe`, `it`, `test`, hooks, and the test runner |
| `node:assert` | Built into Node.js | Assertions such as `strictEqual`, `deepEqual`, and `throws` |
| `tsx` | `devDependencies` in `package.json` | Runs TypeScript test files without a separate build step |

Put tests in a `__tests__` folder near the code under test and use the
`.test.ts` suffix:

```text
src/modules/<module>/<area>/__tests__/<name>.test.ts
```

Current TypeScript test files and their scope:

| Test file | What it covers |
|---|---|
| `src/lib/__tests__/update-fields.test.ts` | Pure field mapping and meeting agent-change rules |
| `src/modules/agents/__tests__/agent-meeting-history.test.ts` | Agent meeting-history input defaults, validation, and duration formatting |
| `src/modules/call/server/__tests__/participant-left.test.ts` | Whether a call should end after a participant leaves |
| `src/modules/call/utils/__tests__/call-duration.test.ts` | Call-duration formatting and edge cases |
| `src/modules/meetings/__tests__/schemas.test.ts` | Meeting create/update agenda schema validation |
| `src/modules/meetings/hooks/__tests__/filters-pagination.test.ts` | Filter and pagination helpers |
| `src/modules/meetings/server/__tests__/stream-user.test.ts` | Least-privilege role assignment for Stream user data |
| `src/modules/meetings/server/__tests__/webhook-events.test.ts` | Webhook event IDs, duplicate delivery, concurrent claims, and retryable effects |
| `src/modules/meetings/utils/__tests__/build-meeting-agent-instructions.test.ts` | Formatting of agent instructions, meeting name, and agenda |
| `src/modules/meetings/utils/__tests__/copy-meeting-link.test.ts` | Meeting URL generation and clipboard/toast behavior using fakes |

`tsx` strips TypeScript types but does not type-check. `npm run build` invokes
the Next.js build, which also performs type checking.

## 3. Existing test commands

`package.json` does not define a `test` script. The repository's TypeScript
tests are invoked directly through `tsx` and Node's test runner. Install
dependencies as described in
[CONTRIBUTING.md](../CONTRIBUTING.md#2-install-dependencies):

```bash
npm install --legacy-peer-deps
```

Run all current TypeScript tests by listing the files:

```bash
npx tsx --test \
  src/lib/__tests__/update-fields.test.ts \
  src/modules/agents/__tests__/agent-meeting-history.test.ts \
  src/modules/call/server/__tests__/participant-left.test.ts \
  src/modules/call/utils/__tests__/call-duration.test.ts \
  src/modules/meetings/__tests__/schemas.test.ts \
  src/modules/meetings/hooks/__tests__/filters-pagination.test.ts \
  src/modules/meetings/server/__tests__/stream-user.test.ts \
  src/modules/meetings/server/__tests__/webhook-events.test.ts \
  src/modules/meetings/utils/__tests__/build-meeting-agent-instructions.test.ts \
  src/modules/meetings/utils/__tests__/copy-meeting-link.test.ts
```

Run one focused test file:

```bash
npx tsx --test src/modules/meetings/server/__tests__/webhook-events.test.ts
```

Filter a file's tests by test name:

```bash
npx tsx --test --test-name-pattern="dispatches once" src/modules/meetings/server/__tests__/webhook-events.test.ts
```

The repository has no npm test script to discover tests automatically. An
explicit file list is portable across the Node.js versions used by the
repository. The Node test runner's quoted glob pattern
(`npx tsx --test "src/**/__tests__/*.test.ts"`) is another option with a
Node.js version that supports test-runner glob patterns; CI currently uses
Node.js 20, so prefer the explicit list when matching CI's runtime.

Relevant scripts in `package.json` are `lint` (`next lint`) and `build`
(`next build`). It also defines `dev`, `start`, `db:push`, `db:studio`, and
`dev:webhook`, but none of these is a test command.

## 4. Meeting-flow coverage and examples

The existing tests cover small parts of meeting flows; they do not exercise
the full browser-to-provider-to-database path.

| Flow | Relevant code and existing test | What is and is not verified |
|---|---|---|
| Meeting creation | `src/modules/meetings/server/procedures.ts` (`meetings.create`); `src/modules/meetings/__tests__/schemas.test.ts`; `src/lib/__tests__/update-fields.test.ts` | Schema tests check valid and invalid agenda inputs, and update-field tests cover update rules. There is no test of the protected tRPC create mutation, agent ownership lookup, database insert, or Stream call/user provisioning. A complete integration flow would create an owned agent and meeting, verify the persisted meeting, and substitute the Stream boundary. |
| Stream webhook handling | `src/app/api/webhook/route.ts`; `src/modules/meetings/server/webhook-events.ts`; `src/modules/meetings/server/__tests__/webhook-events.test.ts`; `src/modules/call/server/__tests__/participant-left.test.ts` | The helper tests cover stable event IDs, duplicate/concurrent delivery, and retry of effects. The participant test covers the call-ending decision. They do not send a signed request to the route, verify Stream signatures, touch a database, or call Stream. |
| Meeting summary generation | `src/app/api/webhook/route.ts` (`call.transcription_ready`); `src/inngest/functions.ts` (`meetingsProcessing`); `src/modules/meetings/utils/__tests__/build-meeting-agent-instructions.test.ts`; `src/modules/meetings/server/__tests__/webhook-events.test.ts` | The instruction test checks prompt construction, and webhook helper tests check effect retry behavior. There is no test of transcript retrieval/parsing, OpenAI summarization, Inngest execution, summary persistence, or failure handling as a complete flow. |

The implemented flow boundaries are useful when choosing assertions:

- `meetings.create` verifies that the selected agent belongs to the caller,
  inserts the meeting, creates its Stream call, and provisions the agent user.
  The current tests cover its input schema, not those side effects.
- `POST /api/webhook` requires the Stream signature and API-key headers,
  verifies the signature, and uses a webhook event claim to avoid duplicate
  processing. Session events update meeting state; a transcription-ready
  event stores the transcript URL and dispatches `meetings/processing`.
  Existing tests cover the claim/effect helper, not the HTTP route or signature
  verification.
- `meetingsProcessing` fetches and parses the transcript, attaches speaker
  names, asks the OpenAI-backed summarizer for a summary, then saves the
  summary and marks the meeting completed. Its failure handler records a
  retryable meeting state. These worker/database/provider behaviors currently
  have no test; only instruction construction and generic webhook effect
  retry behavior have unit coverage.

For new work, keep each test's scope explicit. For example, a unit test can
verify that a transcription-ready event dispatches the expected effect using
a fake callback; an integration test would additionally exercise persistence
and dispatch boundaries; a browser E2E test would verify the corresponding
user-visible journey. Only the first kind has a comparable helper-level test
in the repository today.

## 5. Mocking and external-service boundaries

Routine tests should not make network requests to Stream or OpenAI, start
Inngest, or require real provider credentials.

| Boundary | Current code shape | Testing guidance |
|---|---|---|
| Stream | Meeting procedures and webhook handling use the shared Stream clients. `src/lib/stream-video.ts` and `src/lib/stream-chat.ts` are server-only modules. | Keep unit tests on provider-independent helpers such as `withRegularStreamRole`, `webhookEventId`, and `shouldEndCallAfterParticipantLeft`. For boundary tests, inject a narrow client interface or extract the decision logic so tests can supply a fake; do not call the live SDK. |
| OpenAI | `src/app/api/webhook/route.ts` constructs an OpenAI client when the module loads. `src/inngest/functions.ts` configures the summarizer with the OpenAI API key. | Avoid importing these modules into routine unit tests. Test input preparation and output handling separately; substitute the model boundary in any future integration test. Do not use a real API key for ordinary tests. |
| Inngest | `src/inngest/client.ts` constructs the client at module scope; the webhook and meeting procedures dispatch events, and `src/inngest/functions.ts` defines the worker. | Test pure dispatch decisions or effect callbacks independently. A test of actual Inngest execution needs an explicitly configured test harness; none is present in the repository. |
| tRPC | `src/modules/meetings/server/procedures.ts` defines protected procedures. `src/trpc/init.ts` obtains the authenticated session through Next.js headers. | Test Zod schemas and extracted pure rules at unit tier. A procedure-level test also needs an auth/context setup and isolated database; no tRPC test helper or procedure test is currently present. |
| Database | `src/db/index.ts` creates a Drizzle Neon HTTP client from `DATABASE_URL`. | Do not import database-backed modules into isolated tests unless the test provides a database boundary. No test database, fixture helper, or database lifecycle configuration is currently defined. |

There is no mocking library declared in `package.json`. Follow existing
patterns: dependency injection for browser APIs and small in-memory fakes for
the webhook store/effects. If a module constructs a client at import time,
prefer an injectable boundary or a provider-independent helper over relying on
real credentials or an unconfigured module-mocking framework.

## 6. Database, fixtures, and deterministic tests

The current TypeScript tests use local inputs and in-memory objects; they do
not connect to a database. The application database is created from
`DATABASE_URL` using Drizzle's Neon HTTP driver. CI's build job sets a
placeholder database URL, but does not start a database or verify a database
connection.

There is no repository-defined strategy for an integration-test database, no
database seed/cleanup helper, and no shared fixture setup. For a future
database-backed test:

- Use an explicitly isolated, disposable test database. Never point tests at
  production or a developer's shared database.
- Seed the user, agent, and meeting rows the scenario needs; do not depend on
  pre-existing data.
- Use deterministic names, transcript payloads, and timestamps. Use a unique
  test identifier where tests could run concurrently or share a database.
- Clean up created records in a `finally`/teardown path, or use a transaction
  rollback only if the exercised code and database driver actually support
  that test arrangement.
- Make fixtures test-owned and keep mutable in-memory stores local to each
  test, as `webhook-events.test.ts` does with its `memoryStore()`.

Do not describe these recommendations as an existing database test capability.

## 7. Environment and reliability

- Unit tests should get their inputs from arguments and small fakes, not
  process-wide environment changes or live provider credentials.
- Modules that construct Stream, OpenAI, Inngest, or database clients at
  import time can have environment requirements just by being imported. Keep
  pure unit tests away from those modules unless the required boundaries are
  controlled.
- If a test needs environment variables, use test-only placeholder values and
  restore the previous environment after the test. Never commit credentials
  or copy real `.env` values into tests or CI.
- Avoid shared mutable state. Create stores and arrays in test scope; restore
  patched module functions in teardown when the original behavior is needed
  by another test. `copy-meeting-link.test.ts` replaces `toast` methods in
  `beforeEach`; keep such stubs confined to their test file and restore them
  if later tests need the original methods.
- Prefer fixed dates and exact values over wall-clock assertions, sleeps, and
  polling. Avoid dependence on test order and external service timing.
- Make cleanup unconditional so failed assertions do not leave data, clients,
  or patched globals behind.

CI provides placeholder environment variables for the Next.js build job so it
does not need real application secrets. Those placeholders do not make the
build an integration test.

## 8. CI scope and contributor checklist

`.github/workflows/ci.yml` runs on pull requests to `main` and pushes to
`main`. The workflow uses Node.js 20 and has these checks:

| CI job/step | Command | Scope and status |
|---|---|---|
| Lint job: issue automation tests | `node --test .github/scripts/*.test.js` | Runs the JavaScript tests for repository issue automation; it does not run the TypeScript tests under `src/`. |
| Lint job: lint | `npm run lint` | Runs the package's lint script and is blocking. |
| Build job: build | `npm run build` | Runs `next build` with placeholder environment variables. The step has `continue-on-error: true`, so a build failure is currently reported as a warning and does not block the workflow. |

CI does not run the `src/**/__tests__/*.test.ts` tests. Run the explicit
`npx tsx --test` file list in [section 3](#3-existing-test-commands) when
validating a change to those tests or their code.

The workflow does not start the application, connect to a real database,
invoke Stream/OpenAI, execute the Inngest worker, or run a browser. There is
no configured browser E2E suite or external-infrastructure integration suite
in the repository. A successful CI run therefore does not establish that
those flows work against live services.

Before opening a pull request:

- [ ] Add focused `node:test` coverage for changed pure logic or schemas.
- [ ] Run the relevant test file, then the full explicit TypeScript test list
  when appropriate.
- [ ] Report integration or browser coverage as not run unless you actually
  configured and executed it; state its infrastructure requirements.
- [ ] Check the result of `npm run lint` and `npm run build`, noting that the
  CI build is currently non-blocking.
- [ ] Confirm no routine test needs real external-service credentials.
