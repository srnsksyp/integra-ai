# Operational Observability and Incident Runbook

This runbook explains how to diagnose failed meetings and delayed summaries with the observability available today. It intentionally does not claim that metrics, distributed tracing, or alerting already exist.

Use this guide with:

- [Troubleshooting FAQ](troubleshooting-faq.md) for local setup and common symptoms.
- [Inngest Background Event Processing and Summarizer Workflow](inngest-workflows.md) for function steps and test-event details.

## 1. Current observability map

| Location | What is available | What to inspect |
|---|---|---|
| Local Next.js terminal | Server-side `console.warn`/`console.error` output | Webhook, retry, and summary failures |
| Vercel runtime logs | Production server-side console output and HTTP/function errors | `/api/webhook`, `/api/inngest`, tRPC, database, provider, and timeout failures |
| Inngest dashboard | Event, function run, step input/output, retry, and failure status | `meetings/processing` dispatch, named step failures, and `onFailure` |
| Stream dashboard | Webhook delivery status, payload, response, and signature information | `call.session_ended`, `call.transcription_ready`, `message.new`, and 4xx/5xx responses |
| Neon dashboard | Database health, query/connection errors, and branch/project status | Database availability, connection failures, and row state |
| OpenAI dashboard | Usage, model access, quota, and provider-side request failures | Summary or Ask AI authentication, quota, model, and rate-limit failures |
| Application database | `meetings`, `webhook_events`, and decision-item rows | Current lifecycle state, transcript URL, summary, and webhook claim state |

The application currently has no application metrics endpoint, dashboard, trace exporter, or alerting integration. Provider dashboards and server console logs are the operational sources of truth.

## 2. Current log and correlation data

### Application logs

The current server-side logs are:

- [`src/app/api/webhook/route.ts`](../src/app/api/webhook/route.ts)
  - `console.warn` when Ask AI answers without transcript context.
  - `console.error` when sending an Ask AI reply through Stream Chat fails.
- [`src/inngest/functions.ts`](../src/inngest/functions.ts)
  - `console.error("Meeting summary generation failed", ...)` from `onFailure`, with `meetingId` and an error message.
  - `console.error("Meeting decision extraction failed", ...)`, with `meetingId` and an error message.
- [`src/modules/meetings/server/procedures.ts`](../src/modules/meetings/server/procedures.ts)
  - `console.error("Failed to dispatch meeting summary retry", ...)`, with `meetingId` and the dispatch error.

The route and function source paths are the authoritative reference for current behavior.

### Existing correlation identifiers

The webhook route derives a webhook event ID in [`src/modules/meetings/server/webhook-events.ts`](../src/modules/meetings/server/webhook-events.ts):

1. `x-webhook-id` header.
2. Payload `event_id`.
3. Payload `id`.
4. A `sha256:` hash derived from event identity when no explicit ID exists.

The route stores this ID in `webhook_events` to deduplicate delivery. For `call.transcription_ready`, it sends the same ID as the Inngest event ID:

```text
webhook event ID -> Inngest event ID
```

The current logs include `meetingId` for summary failure, decision extraction failure, and summary retry dispatch failure, but they do not include a structured webhook event ID, event type, request ID, or Inngest run ID. Use the meeting ID and provider dashboard IDs to correlate manually.

### Correlation data to add (proposed)

Add this instrumentation only as a separate implementation task; it is not present today:

- Structured fields: `requestId`, `eventId`, `eventType`, `meetingId`, `effect`, and `deployment`.
- Inngest run/function IDs in application logs.
- A status-transition field (`fromStatus`, `toStatus`) for lifecycle updates.
- A duration field for webhook handling, transcript fetch, summarizer execution, and database updates.
- A sanitized provider error code without request/response bodies.

Do not add secrets, signed URLs, transcript text, prompts, meeting content, user email addresses, or authorization headers to correlation fields.

## 3. Redaction and secrets policy

Before sharing logs or screenshots:

- Remove API keys, OAuth client secrets, database URLs, signing keys, cookies, authorization headers, session tokens, and bearer tokens.
- Remove signed transcript or recording URLs, including query parameters.
- Remove transcript text, meeting summaries, prompts, chat messages, and personal meeting content.
- Remove user names, email addresses, phone numbers, and other personal information unless explicitly authorized.
- Redact full database connection strings; retain only the database/project name if needed.
- Redact provider request IDs only if the provider policy requires it; otherwise keep the ID because it helps support investigation.
- Never paste real values into GitHub issues, pull requests, chat, documentation, or CI logs.

Current `console.error` calls may log an error object. Inspect the object before sharing it. A provider error may include a request URL, headers, response body, or token. Prefer a sanitized error code/message in future structured logs.

## 4. Incident severity and escalation

Use the narrowest severity that matches user impact:

| Severity | Operational meaning | Example | Initial response |
|---|---|---|---|
| SEV-1 | Broad outage or data-integrity risk | Database unavailable, widespread webhook loss, or summary writes affecting many meetings | Page the on-call owner, freeze risky writes, preserve logs, and communicate status |
| SEV-2 | Significant feature degradation | Multiple meetings stuck in `processing`, webhook 5xx responses, or Inngest runs failing | Start an incident channel, gather meeting IDs and provider run IDs, and assign an investigator |
| SEV-3 | Isolated or contained failure | One meeting failed, decision extraction failed while summary completed, or an Ask AI response failed | Reproduce, collect the meeting ID and relevant run/delivery ID, and fix or schedule follow-up |

Escalate to SEV-1 when:

- The database or provider outage affects many users or can corrupt meeting state.
- Secret exposure or unauthorized access is suspected.
- A fix could overwrite completed summaries or other meeting data.

For every incident, record:

- Start time, detection source, affected deployment, and user impact.
- Meeting IDs, webhook event IDs, and Inngest run IDs.
- Current database status and summary/transcript fields.
- Actions taken and the exact rollback or recovery decision.
- A redacted timeline and follow-up owner.

## 5. Stuck-meeting triage checklist

Start with the meeting ID from the UI, database, Stream delivery, or Inngest event. Do not use production meeting IDs in local test events.

1. **Capture scope**
   - Record the meeting ID, deployment, detection time, and whether the meeting is stuck in `active`, `processing`, or `cancelled`.
   - Check whether one meeting or multiple meetings are affected.

2. **Inspect the database row**
   - Query `status`, `started_at`, `ended_at`, `transcript_url`, `summary`, and `updated_at`.
   - Compare the row with the state map in Section 6.

3. **Inspect Stream delivery**
   - In the Stream dashboard, find `call.session_ended`, `call.transcription_ready`, and any `message.new` delivery.
   - Check HTTP response, signature validation, event ID, and payload fields.
   - Confirm `call_cid` contains the meeting ID and `call_transcription.url` is present.

4. **Inspect application logs**
   - In Vercel or the local Next.js terminal, filter by the meeting ID and the `/api/webhook` route.
   - Look for invalid signature, missing fields, database 404/400 responses, `inngest.send` errors, or Ask AI failures.

5. **Inspect Inngest**
   - Find the `meetings/processing` event using the webhook event ID or meeting ID.
   - Inspect the function run and named steps: `fetch-transcript`, `parse-transcript`, `add-speakers`, `load-meeting-context`, `save-summary`, and `extract-decision-items`.
   - Check retries, final failure, and `onFailure`.

6. **Inspect provider dependencies**
   - Check Neon for database availability and connection/query errors.
   - Check OpenAI for authentication, model access, quota, and rate-limit errors.
   - Check Stream for delivery/signature and call/transcript errors.

7. **Choose recovery**
   - Do not manually change state until the database and provider evidence agree.
   - If the row is `cancelled` with `Summary generation failed. Please retry.` and has a transcript URL, the authenticated retry mutation can claim and re-dispatch it.
   - If the row is `processing` and no Inngest run exists, investigate event dispatch and retry from the supported retry path.
   - If the row is `completed` with a summary, do not rerun summary processing unless there is a documented data correction requirement.
   - If a fix requires changing state directly, preserve the before/after row, obtain approval for production, and verify the result.

## 6. Failure-to-database-state map

The meeting status enum in [`src/db/schema.ts`](../src/db/schema.ts) is `upcoming`, `active`, `completed`, `processing`, and `cancelled`.

| Failure point | Database state expected | Meaning | Next investigation |
|---|---|---|---|
| No `call.session_started` observed | `upcoming` | Meeting has not activated. | Check Stream call creation and `call.session_started` delivery. |
| `call.session_started` accepted | `active` | Call is active. | Check Stream call/session and OpenAI realtime setup. |
| `call.session_started` failed after activation | Restored to the prior status | The route rolls back `active` when realtime setup throws. | Inspect the route error and prior status. |
| `call.session_ended` missing or ignored | `active` | The route only changes `active` rows to `processing`. | Check Stream delivery and whether a row was already moved. |
| `call.session_ended` accepted | `processing` | Call ended; summary processing is expected. | Check `call.transcription_ready` and Inngest dispatch. |
| `call.transcription_ready` missing URL or ID | Previous status remains | The route returns 400 before database or event changes. | Inspect payload fields and Stream delivery. |
| `call.transcription_ready` accepted | `processing` plus `transcript_url` | Transcript URL was saved and `meetings/processing` was sent. | Check Inngest event/run and `save-summary`. |
| Inngest dispatch throws | `processing` plus `transcript_url` | The route response fails and Stream delivery should retry. | Inspect Vercel logs and Stream retry; verify event ID dedupe. |
| Inngest run is delayed or stuck | `processing` | No completed summary has been saved. | Inspect run state, retries, step failures, and provider dependencies. |
| Inngest `onFailure` completed | `cancelled` plus `Summary generation failed. Please retry.` | The function exhausted or rejected retries. | Inspect the failed run and error message; use the retry mutation if eligible. |
| `save-summary` completed | `completed` plus summary | Summary write succeeded. | Check decision extraction separately; it cannot undo the summary. |
| Decision extraction failed | `completed` plus summary | The contained extraction error is logged, but summary remains valid. | Inspect `Meeting decision extraction failed` and decision-item rows. |
| Retry dispatch throws | `cancelled` plus failure summary | The mutation restores the eligible cancelled state. | Inspect `Failed to dispatch meeting summary retry`. |

The route uses `webhook_events` to deduplicate delivery. A duplicate delivery returns `{ status: "duplicate" }` and does not re-run the effect. A failed delivery releases the event claim so it can retry.

## 7. Sample investigation commands

Use placeholders and environment variables. Never paste a real database URL or secret into a command, issue, or log.

### Inspect a meeting row

Set a placeholder meeting ID in your shell, then use the configured database URL:

```bash
export MEETING_ID='MEETING_ID'
psql "$DATABASE_URL" -c "
SELECT id, status, started_at, ended_at, transcript_url, summary, updated_at
FROM meetings
WHERE id = '$MEETING_ID';
"
```

For a production database, use an approved read-only connection and follow your organization's database-access process.

### Inspect webhook claim rows

```bash
psql "$DATABASE_URL" -c "
SELECT event_id, created_at
FROM webhook_events
ORDER BY created_at DESC
LIMIT 20;
"
```

Use the event ID to correlate Stream delivery and Inngest event data. Do not include the full row in a public report.

### Check a deployed endpoint

```bash
curl -sS -o /dev/null -w '%{http_code}\n' \
  https://integra.example.com/api/inngest
```

This checks reachability only. A successful HTTP response does not prove that the function is synced or that database/OpenAI access works.

### Check source references

```bash
node scripts/check-observability-source-refs.mjs
```

The check verifies that the runbook's required source files and behavior markers still exist.

## 8. Provider investigation workflow

### Stream

1. Find the delivery by event type and time.
2. Confirm the endpoint is `/api/webhook`.
3. Check response status and response body.
4. Check signature/API-key headers and the configured app.
5. Compare the webhook event ID with `webhook_events` and the Inngest event ID.
6. Verify the payload contains the expected `meetingId`, `call_cid`, or transcript URL.

If the route responds 401, signature verification failed. If it responds 400, required headers or payload fields are missing. If it responds 404, the meeting or agent row was not found.

### Inngest

1. Find the `meetings/processing` event and function run.
2. Confirm the event data contains `meetingId` and `transcriptUrl`.
3. Inspect each named step and the final failure.
4. Check whether `onFailure` ran and whether it changed the meeting row.
5. Confirm the `INNGEST_SIGNING_KEY` belongs to the selected environment.

The local Inngest Dev UI is `http://localhost:8288`; the application endpoint is `http://localhost:3000/api/inngest`.

### Neon

1. Check database/project/branch health and connection errors.
2. Confirm the deployment's `DATABASE_URL` points to the intended database.
3. Use the meeting query in Section 7 to inspect status and timestamps.
4. Check for query errors, connection exhaustion, or schema mismatch.

Do not paste a real connection string into a ticket or terminal recording.

### OpenAI

1. Check model access, quota, authentication, and rate-limit errors.
2. Determine whether the failure occurred in summarization or Ask AI.
3. Correlate the error time with the Inngest run or Vercel request.
4. Check whether a summary was already saved before a later decision-extraction failure.

## 9. Metrics and alerting (proposed)

The repository does not currently emit application metrics or configure alert rules. Do not describe the following as active:

- Webhook deliveries by event type and HTTP result.
- Webhook claim/release and duplicate-delivery counts.
- Inngest event dispatch attempts and failures.
- Meeting processing duration and age by status.
- Summary success/failure counts by named step.
- Database query/connection errors.
- OpenAI and Stream provider error counts.

A future metrics implementation should use a provider-neutral counter/histogram model and a structured log fallback. Proposed alert examples:

- SEV-1: database or webhook endpoint unavailable for more than 5 minutes.
- SEV-2: more than 5 meetings remain `processing` for 15 minutes, or webhook 5xx rate exceeds 5% over 10 minutes.
- SEV-2: `meetings/processing` dispatch failures exceed a small sustained threshold.
- SEV-3: decision extraction failures while summaries continue to complete.

Validate thresholds against actual traffic before enabling alerts. Alerting must avoid logging meeting content or credentials.

## 10. Recovery and follow-up

After recovery:

1. Verify the meeting row and summary using the approved database access path.
2. Confirm the provider delivery/run completed or was intentionally abandoned.
3. Re-run only the supported retry path when the row is eligible.
4. Check for duplicate summaries or duplicate decision items.
5. Record the incident timeline, root cause, and owner.
6. Add a targeted follow-up for missing correlation or alerting only when the incident demonstrates a need.

For local troubleshooting, use [Troubleshooting FAQ](troubleshooting-faq.md). For Inngest step details and test events, use [Inngest Background Event Processing and Summarizer Workflow](inngest-workflows.md).
