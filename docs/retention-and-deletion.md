# Meeting Retention Policies, Legal Holds, and Audited Deletion Workflows

This guide documents Integra.AI's end-to-end lifecycle for configurable meeting retention, legal holds, export-before-delete enforcement, staged deletion requests, immutable audit logging, automated daily Inngest sweeps, and webhook purge guards.

## Key Source Files

- **Database migration & trigger:** `drizzle/0007_retention_deletion.sql`
- **Schema definitions:** `src/db/schema.ts`
- **Types & validation schemas:** `src/modules/retention/types.ts`, `src/modules/retention/schemas.ts`
- **Policy evaluation & helpers:** `src/modules/retention/server/policy-logic.ts`
- **Staged deletion executor & sweep fan-out:** `src/modules/retention/server/deletion-executor.ts`
- **Manual deletion validation:** `src/modules/retention/server/manual-deletion-service.ts`
- **Webhook purge guards:** `src/modules/retention/server/webhook-guard.ts`, `src/modules/retention/server/webhook-guard-logic.ts`, `src/app/api/webhook/route.ts`
- **Inngest cron & worker functions:** `src/inngest/functions.ts`
- **tRPC API router:** `src/modules/retention/server/procedures.ts`

## Database Model

Migration `0007_retention_deletion.sql` adds retention tracking columns to `meetings` and introduces four tables:

### Columns Added to `meetings`

- `legal_hold` (`boolean`, default `false`) — Blocks manual and automatic deletion while enabled.
- `legal_hold_reason` (`text`, nullable) — Optional reason (up to 500 characters in `setLegalHoldSchema`).
- `legal_hold_set_at` (`timestamp`, nullable) — Timestamp when the hold was applied.
- `transcript_purged_at` (`timestamp`, nullable) — Set when transcript data is purged.
- `recording_purged_at` (`timestamp`, nullable) — Set when recording data is purged.
- `redacted_at` (`timestamp`, nullable) — Set when an `assets`-scope redaction completes.

### Retention Tables & Constraints

| Table | Purpose | Key Constraints / Indexes |
| --- | --- | --- |
| `retention_policies` | Per-user retention configuration | Unique index on `user_id`; `transcript_retention_days` and `recording_retention_days` must be `NULL` or between `1` and `3650` days |
| `meeting_export_requests` | Tracks meeting exports (`json`, `markdown`) | Indexes on `(user_id, created_at)` and `(target_meeting_id, status)`; `meeting_id` uses `ON DELETE SET NULL` |
| `meeting_deletion_requests` | Staged manual and automatic deletion jobs | Partial unique index on `idempotency_key` where `status <> 'cancelled'`; partial unique index on `(target_meeting_id, scope)` where `status IN ('pending', 'in_progress')` |
| `meeting_deletion_audit` | Append-only audit log for retention, legal hold, export, and deletion actions | Protected by `prevent_meeting_deletion_audit_mutation_trigger`; all foreign keys use `ON DELETE SET NULL` |

### Append-Only Audit Log Immutability

`meeting_deletion_audit` is enforced as append-only at the PostgreSQL layer via the `prevent_meeting_deletion_audit_mutation()` trigger function (`BEFORE UPDATE OR DELETE`):

- `DELETE` statements are always rejected.
- `UPDATE` statements are rejected unless the only columns changed are foreign-key references (`user_id`, `actor_id`, `meeting_id`, `deletion_request_id`, `export_request_id`) being nulled out by PostgreSQL's `ON DELETE SET NULL` referential action after the parent row is removed. All core fields (`id`, `target_meeting_id`, `target_meeting_name`, `action`, `status`, `details`, `created_at`) must remain unchanged.

Keeping `target_meeting_id` and `target_meeting_name` as non-FK snapshots preserves historical audit records even after a meeting or user account is permanently deleted.

## Retention Modes and Windows

Each user can configure one policy in `retention_policies`:

- **`transcriptRetentionDays`** / **`recordingRetentionDays`**: Integer between `1` and `3650` days, or `null` (no expiration for that asset).
- **`autoDeleteEnabled`**: Defaults to `false`. Enabling automatic deletion requires at least one of `transcriptRetentionDays` or `recordingRetentionDays` to be non-null (enforced by `retentionPolicyUpsertSchema`).
- **`deletionMode`** (`retention_deletion_mode` enum):
  - `redact_assets` *(default)*: Redacts expired assets while keeping the meeting row.
    - Only transcript expired → `scope: "transcript"`.
    - Only recording expired → `scope: "recording"`.
    - Both expired → `scope: "assets"`.
  - `delete_meeting`: Evaluates the longest configured retention window (`max(transcriptRetentionDays, recordingRetentionDays)`). Once `referenceDate <= now - maxWindowDays`, the sweep schedules `scope: "meeting"`. If only an earlier window has expired, it purges the expired asset(s) first using `transcript`, `recording`, or `assets`.
- **`requireExportBeforeDelete`**: Boolean (default `false`). See [Export-Before-Delete Rules](#export-before-delete-rules).

For eligibility evaluation (`evaluateMeetingRetention` in `policy-logic.ts`):

- Only meetings with status `completed` or `cancelled` are eligible.
- The reference timestamp is `meeting.endedAt ?? meeting.createdAt`.
- Meetings under `legalHold` are always skipped with action `skip_legal_hold`.

## Deletion Scopes and Step Execution

Deletion requests use the `deletion_scope` enum and execute tracked steps stored in `meeting_deletion_requests.step_states`:

| Scope | Applicable Steps (in order) | Database Effect |
| --- | --- | --- |
| `transcript` | `stream_transcription`, `database` | Sets `transcriptUrl = null`, `transcriptPurgedAt = now` |
| `recording` | `stream_recording`, `database` | Sets `recordingUrl = null`, `recordingPurgedAt = now` |
| `assets` | `stream_transcription`, `stream_recording`, `stream_chat`, `database` | Sets `transcriptUrl = null`, `recordingUrl = null`, `summary = null`, `transcriptPurgedAt = now`, `recordingPurgedAt = now`, `redactedAt = now` |
| `meeting` | `stream_transcription`, `stream_recording`, `stream_chat`, `stream_call`, `database` | Deletes the `meetings` row |

### Request Status Lifecycle

`deletion_request_status` enum values: `pending`, `in_progress`, `completed`, `partial_failure`, `failed`, `cancelled`.

- **Step ordering safeguard:** `stream_call` runs only after `stream_transcription`, `stream_recording`, and `stream_chat` succeed so retries can still enumerate session assets on Stream.
- **Partial provider failures:** For non-`meeting` scopes, if a provider step fails after another asset step already succeeded, the executor still clears the DB URL and sets the corresponding `*_purged_at` timestamp for the asset that was already deleted externally, preventing dangling references to removed Stream files.
- **Cancellation & retry:**
  - `canCancelDeletionStatus` allows cancelling `pending`, `partial_failure`, or `failed` requests.
  - `canRetryDeletionStatus` allows retrying `partial_failure` or `failed` requests.
- **Scope conflict detection:** `doDeletionScopesConflict` prevents concurrent active requests on overlapping scopes (for example, `assets` conflicts with `transcript` or `recording`, and `meeting` conflicts with every scope). This is reinforced by the partial unique index `meeting_deletion_requests_active_scope_idx`.
- **Stream 404 tolerance:** `isStreamNotFoundError` treats HTTP `404`, Stream error code `16`, and not-found messages as absent resources so retries remain idempotent.

## Legal-Hold Behavior

Legal holds block destructive operations across all entry points:

1. **Manual requests (`requestManualMeetingDeletion`):** Throws `TRPCError` with code `PRECONDITION_FAILED` when `meeting.legalHold` is `true`.
2. **Retention sweep evaluation (`evaluateMeetingRetention`):** Returns `skip_legal_hold` and logs a `retention_sweep_skipped_legal_hold` audit entry.
3. **TOCTOU race protection (`executeDeletionRequest`):** Re-checks `legalHold` immediately before any database mutation (including partial asset redactions). If a hold was enabled concurrently while provider steps were running, execution aborts via `abortDueToLegalHold`, marks the request `partial_failure` (if external provider steps already deleted assets) or `failed`, and appends a `deletion_blocked_legal_hold` audit record.
4. **Webhook protection:** If `legalHold` is `true` and an asset URL already exists, incoming media webhooks are skipped with reason `legal_hold_preserved` so held URLs cannot be overwritten.
5. **Audit snapshots (`buildLegalHoldAuditDetails`):** Records `legalHold`, `hasReason`, `legalHoldReason`, and (on release) `releaseReason`.

## Export-Before-Delete Rules

Meeting exports are stored in `meeting_export_requests` with format `json` or `markdown` and statuses `pending`, `processing`, `completed`, `failed`, or `cancelled`. Configurable sections include `includeTranscript`, `includeSummary`, `includeDecisions`, `includeTasks`, and `includeRecordingUrl` (all default to `true`).

When `policy.requireExportBeforeDelete` is enabled:

- Manual deletion requests with scope `meeting` or `assets` (via `retention.requestDeletion` or `meetings.remove`) require at least one **completed** export request for that meeting.
- If no completed export exists, `requestManualMeetingDeletion` throws `TRPCError({ code: "PRECONDITION_FAILED" })`.
- Permanent `meeting` deletions additionally require `confirmPermanentDelete: true` (`BAD_REQUEST` otherwise).
- Cancelled export requests do not satisfy the requirement.

## Daily Inngest Retention Sweep Fan-Out

Automatic retention runs as a two-function fan-out in `src/inngest/functions.ts`:

1. **`meetings/retention-sweep` (Cron dispatcher)**
   - Schedule: `0 2 * * *` (daily at 02:00 UTC), `retries: 1`.
   - Calls `dispatchRetentionPolicySweeps`, which queries `retention_policies` where `auto_delete_enabled = true` in cursor-paginated batches (`POLICY_SWEEP_PAGE_SIZE = 100`, ordered by `id`).
   - Fans out `meetings/retention.user-sweep` events in chunks (`POLICY_EVENT_FANOUT_CHUNK_SIZE = 50`) via `step.sendEvent`.
2. **`meetings/retention-user-sweep` (Per-user worker)**
   - Triggered by event `meetings/retention.user-sweep` with `{ userId }`, `retries: 1`.
   - Throws `NonRetriableError` if `userId` is missing; skips if the user no longer has an active auto-delete policy.
   - Calls `runRetentionSweepForPolicy` with cursor pagination (`DEFAULT_RETENTION_SWEEP_BATCH_SIZE = 100`).
   - Builds idempotency keys using `retention:<userId>:<meetingId>:<scope>`.
   - Skips existing requests in `completed`, `cancelled`, or `in_progress` states, and stops auto-retrying `partial_failure`/`failed` requests once `attemptCount >= MAX_AUTO_RETRY_ATTEMPTS` (`3`).

## Webhook Purge Guards

Stream can deliver late or retried `call.transcription_ready` and `call.recording_ready` webhooks after a purge or deletion has started. Both handlers in `src/app/api/webhook/route.ts` route updates through `applyRetentionGuardedMediaWebhook` (`src/modules/retention/server/webhook-guard.ts`):

- Checks the meeting's `transcriptPurgedAt`, `recordingPurgedAt`, and `redactedAt` timestamps.
- Queries `meeting_deletion_requests` for any blocking request (`pending`, `in_progress`, `completed`, or `partial_failure`) matching the asset's scope (`[asset, "assets", "meeting"]`).
- Skips updating the URL if:
  - The meeting is missing (`status: "not_found"` → HTTP `404`), or
  - Any purge timestamp or blocking deletion scope is present (`reason: "retention_or_deletion_active"`), or
  - `legalHold` is `true` and the asset URL is already populated (`reason: "legal_hold_preserved"`).
- Enforces the same conditions atomically in PostgreSQL using a conditional `UPDATE ... WHERE` with `isNull(purgedColumn)`, `isNull(meetings.redactedAt)`, `or(eq(meetings.legalHold, false), isNull(urlColumn))`, and `notExists(...)` against `meeting_deletion_requests`, preventing concurrent race conditions.
- When skipped, the webhook handler returns HTTP `200` `{ status: "skipped", reason }` and does **not** trigger post-meeting processing or outbound webhook events.

## tRPC API Surface

All retention procedures in `src/modules/retention/server/procedures.ts` use `protectedProcedure`:

- **Policy & preferences:** `getPolicy`, `upsertPolicy`, `getPiiRedactionPreference`, `updatePiiRedactionPreference`
- **Legal hold:** `setLegalHold`
- **Exports:** `requestExport`, `cancelExport`, `listExports`
- **Deletions:** `requestDeletion`, `retryDeletion`, `cancelDeletion`, `listDeletionRequests`
- **Audit & sweeps:** `listAuditLogs`, `previewRetentionSweep`, `runRetentionSweep`
