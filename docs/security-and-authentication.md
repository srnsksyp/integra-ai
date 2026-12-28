# Authorization and Isolation Guide

This guide explains how Integra.AI currently resolves a session, scopes tRPC
procedures, and treats trusted service boundaries. Use it when adding a
procedure or feature so that a caller cannot access another user's data.

This is a current-state guide. It documents user-only isolation and does not
claim that workspace or tenant isolation exists yet.

## 1. Current security model

The current authorization boundary is a signed-in Better Auth user:

- `protectedProcedure` resolves the current session from request headers.
- Procedures use `ctx.auth.user.id` as the owner ID.
- Application tables use `userId` or `ownerId` to represent personal ownership.
- A procedure must include the current user ID in every read or write that can
  expose or change a user-owned resource.

There is no workspace membership table, workspace role table, or workspace
ID on the application tables in the current schema. Do not describe the
application as tenant-isolated or workspace-isolated.

The `createTRPCContext` placeholder `{ userId: "user_123" }` is not an
authorization source. Protected procedures independently resolve the Better
Auth session.

## 2. Better Auth session resolution

[`src/lib/auth.ts`](../src/lib/auth.ts) creates the Better Auth server instance
with the Drizzle adapter and the tables from
[`src/db/schema.ts`](../src/db/schema.ts).

[`src/trpc/init.ts`](../src/trpc/init.ts) defines `protectedProcedure`:

1. It calls `headers()` from `next/headers`.
2. It calls `auth.api.getSession({ headers: await headers() })`.
3. If no session is returned, it throws `TRPCError` with code `UNAUTHORIZED`.
4. If a session exists, it adds `auth: session` to the procedure context.

The procedure resolver uses `ctx.auth.user.id`. It must not accept a user ID
from the client as the authorization identity.

The browser's `authClient.useSession()` is a UI convenience. It does not
replace server-side validation. Every protected tRPC request resolves the
session again.

## 3. Ownership patterns

Use the same patterns as the existing procedures:

### Direct owner filter

For a row with `userId` or `ownerId`, include both the requested resource ID
and the authenticated user ID:

```ts
and(eq(table.id, input.id), eq(table.userId, ctx.auth.user.id))
```

For a mutation, repeat the ownership filter in the `WHERE` clause. A prior
read is not a substitute for an ownership-filtered write.

### Owner join

When a child row is accessed through a parent, filter both the child ownership
field and the parent ownership field. The task procedures use this pattern:

```ts
and(
  eq(meetingTasks.ownerId, actor),
  eq(meetings.userId, actor)
)
```

Do not rely only on a meeting ID or task ID.

### Create from an owned parent

When creating a child resource, set `userId`/`ownerId` from the session and
verify that the selected parent is owned by the same user. Prefer an
insert-select or a transaction when the ownership check and insert must be
atomic.

### Recheck at write time

For updates and deletes, repeat the ownership condition in the write. Add a
status or version condition where concurrent lifecycle transitions could
otherwise overwrite a newer state.

### Missing versus forbidden

Current procedures generally return `NOT_FOUND` for an inaccessible resource.
An owner-scoped query returns no row, so the caller cannot distinguish a
missing resource from another user's resource. Preserve this behavior unless
the feature has a documented reason to reveal existence.

## 4. Protected tRPC router map

The application router is
[`src/trpc/routers/_app.ts`](../src/trpc/routers/_app.ts). Its four routers
currently contain only protected procedures:

| Router and procedures | Ownership data and rule |
|---|---|
| `agents.create` | Sets `agents.userId` from `ctx.auth.user.id`; the caller cannot choose another owner. |
| `agents.update`, `agents.remove`, `agents.getOne`, `agents.getMany` | Filter `agents.userId` by `ctx.auth.user.id`. Mutations repeat the filter in the write. |
| `dashboard.getOverview` | Filters meeting totals, activity, status, top agents, and recent meetings by `meetings.userId` or `agents.userId` for the session user. |
| `meetings.retrySummaryProcessing` | Requires a meeting with both `meetings.id` and `meetings.userId === ctx.auth.user.id`; the write also checks status and failure state. |
| `meetings.generateChatToken` | Uses the authenticated user ID as the Stream Chat identity. It does not access a meeting resource. |
| `meetings.getTranscript` | First requires the meeting to be owned by the session user. It then resolves transcript speaker IDs from global `user` and `agents` tables; this lookup is not per-speaker ownership-filtered. |
| `meetings.getDecisionItems`, `meetings.getOpenDecisionItems` | Require the meeting and decision-item `userId` to match the session user. |
| `meetings.updateDecisionItem`, `meetings.resolveDecisionItem`, `meetings.removeDecisionItem` | Filter `meetingDecisionItems.id` and `meetingDecisionItems.userId` by the session user. |
| `meetings.generateToken` | Uses the authenticated user ID as the Stream Video identity. It does not accept a caller-supplied user ID. |
| `meetings.cancel`, `meetings.remove`, `meetings.update`, `meetings.getOne`, `meetings.getMany` | Filter `meetings.id` and `meetings.userId` by the session user. Updates repeat the ownership filter in the write. |
| `meetings.create` | Requires the selected agent to have `agents.userId === ctx.auth.user.id`; the created meeting gets the session user's ID. |
| `tasks.list`, `tasks.suggestions`, `tasks.create`, `tasks.edit`, `tasks.remove`, `tasks.history`, `tasks.accept`, `tasks.reject`, `tasks.suggestFromSummary` | Require the task or suggestion `ownerId` and related meeting `userId` to match the session user. Assignment is limited to the current owner or `null` in the current model. |

The procedure implementations are in:

- [`src/modules/agents/server/procedures.ts`](../src/modules/agents/server/procedures.ts)
- [`src/modules/dashboard/server/procedures.ts`](../src/modules/dashboard/server/procedures.ts)
- [`src/modules/meetings/server/procedures.ts`](../src/modules/meetings/server/procedures.ts)
- [`src/modules/meetings/server/task-procedures.ts`](../src/modules/meetings/server/task-procedures.ts)

### Agent and meeting relationship checks

Meeting creation and agent changes must verify that the selected agent is owned
by the same user. A meeting can only refer to an agent that the authenticated
user owns.

`meetings.update` also rechecks the meeting status before allowing an agent
change. This prevents a concurrent lifecycle transition from being overwritten
by a stale update.

### Decision-item ownership

`meetingDecisionItems.userId` mirrors the meeting owner. It is the
authorization field used by procedures. `ownerUserId` is a reference for
assignment/display; it is not a separate authorization scope. A caller cannot
assign the item to an arbitrary user through `assignToMe`; that flag resolves
only to the current session user.

### Task ownership

Tasks and suggestions use `ownerId`, while their parent meeting uses
`meetings.userId`. Both must match the session user. The current task model
allows assignment only to the current owner or no assignee. It does not
implement workspace-member assignment.

## 5. Existing tables and ownership fields

[`src/db/schema.ts`](../src/db/schema.ts) contains:

| Table | Authorization-relevant fields |
|---|---|
| `user` | Identity record; `id` is the authenticated user ID. |
| `session` | `userId` links a session to `user.id`. |
| `account` | `userId` links a provider/password account to `user.id`. |
| `verification` | Better Auth verification state; it is not an application ownership scope. |
| `agents` | `userId` is the personal owner. |
| `meetings` | `userId` is the personal owner; `agentId` points to an agent. |
| `meetingDecisionItems` | `userId` mirrors the meeting owner; `meetingId` links to the meeting; `ownerUserId` is assignment/display data. |
| `meetingTaskSuggestions` | `ownerId` is the personal owner; `meetingId` links to the meeting. |
| `meetingTasks` | `ownerId` is the personal owner; `meetingId` links to the meeting; `assigneeId` is currently limited to the owner or `null`. |
| `meetingTaskAudit` | Records task changes; access is mediated through the owning task and meeting. |
| `webhookEvents` | Deduplicates provider event IDs; it is not a user authorization table. |

The schema has no `workspace`, `workspaceMember`, `workspaceRole`, or
`workspaceId` table/column. The current isolation boundary is therefore
personal user ownership, not workspace tenancy.

## 6. Stream trust boundaries

Stream identities are not a substitute for Better Auth session resolution.

### tRPC token procedures

`meetings.generateToken` and `meetings.generateChatToken` are protected. They
use `ctx.auth.user.id` to create or upsert a Stream identity and issue a token.
The caller cannot choose a different user ID.

### Stream webhook route

[`src/app/api/webhook/route.ts`](../src/app/api/webhook/route.ts) is a
server-to-server boundary, not a tRPC session boundary:

- It requires `x-signature` and `x-api-key`.
- It verifies the exact raw body with `streamVideo.verifyWebhook`.
- A missing header returns HTTP 400 and an invalid signature returns HTTP 401.
- The route checks only that `x-api-key` is present; it does not compare the
  header value to a separate environment variable.
- Parsing, deduplication, database writes, and event effects occur only after
  signature verification.

The webhook uses provider-signed event data to find a meeting ID. It does not
have a Better Auth session and must not be made to trust an arbitrary caller
supplied meeting ID. Preserve signature verification before parsing or
processing.

## 7. Inngest trust boundaries

[`src/app/api/inngest/route.ts`](../src/app/api/inngest/route.ts) serves the
Inngest endpoint using the client in
[`src/inngest/client.ts`](../src/inngest/client.ts).

Inngest events are trusted workflow messages, not tRPC calls. The endpoint
and event signing setup are the boundary; the handler does not resolve a
Better Auth session. Event data contains a meeting ID and, for summary
processing, a transcript URL.

The Inngest function loads or updates the meeting by ID. It must not infer a
user from event data or accept a user ID supplied by a client. If a new
workflow needs user-specific authorization, pass a verified ownership context
or re-check the resource in a trusted server step; do not treat event payload
fields as a session.

## 8. Proposed workspace model

A future workspace model should be introduced explicitly. A proposed design
would add:

- A workspace record with a stable workspace ID.
- Workspace membership linking a user, workspace, and role.
- A workspace ID on resources that belong to a workspace.
- Procedure middleware that resolves membership and permission for the
  selected workspace.
- Ownership filters that include both workspace ID and the permission rule.

The current code does not implement that model. Do not add a `workspaceId`
input and assume that it is secure. The server must resolve membership and
roles from the authenticated session and database.

Until workspace authorization lands:

- Treat `userId`/`ownerId` as the only application isolation scope.
- Do not infer membership from transcript speaker IDs.
- Do not allow arbitrary user-ID assignment.
- Do not claim that meeting participants, task assignees, or decision-item
  owners have workspace access.

## 9. Procedure review checklist

For every new or changed procedure, verify:

- [ ] The procedure uses `protectedProcedure` when it accesses user data.
- [ ] The session is resolved by `protectedProcedure`; no client user ID is
      trusted.
- [ ] The procedure uses `ctx.auth.user.id` for the ownership scope.
- [ ] Every resource lookup includes the resource ID and owner scope.
- [ ] Every update/delete repeats the owner scope in the write condition.
- [ ] A selected parent or related resource is owned by the same user.
- [ ] A child lookup filters both child ownership and parent ownership.
- [ ] A write that depends on a prior ownership check is atomic or rechecks
      ownership at write time.
- [ ] Input validation cannot choose another owner or bypass a required
      relationship.
- [ ] Missing/inaccessible resources remain indistinguishable when that is
      intended.
- [ ] Stream identity values come from `ctx.auth.user.id`.
- [ ] Webhook and Inngest handlers preserve their provider trust boundary.
- [ ] A new workspace concept is not claimed until membership and role checks
      exist.
- [ ] Tests include two users and prove that user A cannot read, update, or
      delete user B's resources.
- [ ] Tests cover a selected foreign agent, meeting, task, or suggestion.
- [ ] Tests cover concurrent lifecycle changes where the procedure has a
      status or version guard.

## 10. Contributor authorization tests

At minimum, add tests for:

1. An unauthenticated request receives `UNAUTHORIZED`.
2. User A can access their own resource.
3. User A cannot read user B's resource.
4. User A cannot update or delete user B's resource.
5. User A cannot create a meeting using user B's agent.
6. User A cannot edit or accept a task/suggestion owned by user B.
7. A task or suggestion lookup cannot bypass the related meeting owner check.
8. A stale update cannot overwrite a concurrent status transition.
9. A webhook with a missing or invalid signature cannot change database state.
10. An Inngest workflow cannot accept a caller-supplied user ID as authorization.

Run the repository's existing checks and the focused test file for a changed
procedure:

```bash
npm run lint
npm run build
```

For documentation-only changes, review every relative link and checklist item;
do not claim that database integration tests ran unless they were performed.

## 11. Related guidance

- [`docs/authentication.md`](authentication.md): Better Auth configuration,
  session lifecycle, and local authentication setup.
- [`docs/trpc-api-reference.md`](trpc-api-reference.md): tRPC procedure shapes,
  error behavior, and current ownership rules.
- [`docs/stream-integration.md`](stream-integration.md): Stream identities,
  webhook signature verification, and provider trust boundaries.
- [`docs/inngest-workflows.md`](inngest-workflows.md): Inngest event processing,
  summary retry ownership, and failure handling.
- [`docs/MEETING_TASKS.md`](MEETING_TASKS.md): current personal-owner task
  model and the pending workspace authorization boundary.
- [`docs/deployment.md`](deployment.md): production environment and security
  checklist.
