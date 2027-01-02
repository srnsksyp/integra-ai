# Environment Configuration

This is the authoritative provisioning guide for local, preview, and production deployments. The root [`env.example`](../env.example) is the copyable application template. Values in examples are placeholders only; never commit real credentials.

The application uses:

- PostgreSQL through Drizzle and the Neon HTTP driver.
- Better Auth with email/password and optional GitHub/Google OAuth.
- Stream Video and Stream Chat.
- OpenAI for live meeting and processing features.
- Resend for email notifications.
- Signed media, webhook secrets, and ngrok development webhooks.
- Inngest for meeting-processing events.
- GitHub Actions variables and the built-in `GITHUB_TOKEN`.

## 1. Scope and requirement legend

| Scope | Meaning |
|---|---|
| **Server secret** | Must remain in server/runtime configuration. Never use a `NEXT_PUBLIC_` name or expose it to browser code. |
| **Server configuration** | Server-only value that is not normally a secret, but is still not intended for browser bundles. |
| **Public** | A browser-safe value. Next.js exposes `NEXT_PUBLIC_*` variables to client bundles; do not put credentials or tokens in them. |
| **GitHub Actions configuration** | Repository variable or built-in token used only by workflow jobs. |

Requirement labels:

- **Required**: needed for the application or a feature to work.
- **Conditional**: needed only when enabling the named provider or feature.
- **Optional**: not required by the current application path, or used only by tests/automation.
- **Unused**: retained in `env.example` for compatibility but not read by current source.

## 2. Application provisioning matrix

Provision the same provider pair together. Do not mix credentials from different Stream apps or OAuth apps.

| Variable | Requirement | Scope | Purpose and expected value |
|---|---|---|---|
| `DATABASE_URL` | Required | Server secret | PostgreSQL connection URL for the application and Drizzle. Use the intended database's URL, including `sslmode=require` for Neon. |
| `BETTER_AUTH_SECRET` | Required | Server secret | High-entropy secret used by Better Auth to sign/authenticate sessions. Generate a unique value per environment. |
| `BETTER_AUTH_URL` | Required | Server configuration | Canonical application origin, for example `http://localhost:3000` locally or `https://integra.example.com` in production. Do not include a trailing slash or API path. |
| `GITHUB_CLIENT_ID` | Conditional | Server configuration | GitHub OAuth App client ID. Configure together with `GITHUB_CLIENT_SECRET`. |
| `GITHUB_CLIENT_SECRET` | Conditional | Server secret | GitHub OAuth App client secret for the same app as `GITHUB_CLIENT_ID`. |
| `GOOGLE_CLIENT_ID` | Conditional | Server configuration | Google OAuth web client ID. Configure together with `GOOGLE_CLIENT_SECRET`. |
| `GOOGLE_CLIENT_SECRET` | Conditional | Server secret | Google OAuth web client secret for the same client as `GOOGLE_CLIENT_ID`. |
| `NEXT_PUBLIC_STREAM_VIDEO_API_KEY` | Required for Video | Public | Stream Video API key. It is bundled for browser SDK use and must belong to the app whose `STREAM_VIDEO_SECRET_KEY` is configured. |
| `STREAM_VIDEO_SECRET_KEY` | Required for Video | Server secret | Stream Video server secret used for tokens and webhook signature verification. Never place it in a `NEXT_PUBLIC_*` variable. |
| `NEXT_PUBLIC_STREAM_CHAT_API_KEY` | Required for Chat | Public | Stream Chat API key. It is bundled for browser SDK use and must belong to the app whose `STREAM_CHAT_SECRET_KEY` is configured. |
| `STREAM_CHAT_SECRET_KEY` | Required for Chat | Server secret | Stream Chat server secret used for server operations and tokens. |
| `OPENAI_API_KEY` | Required for AI features | Server secret | OpenAI API key used by live meeting and summary-processing paths. |
| `OPENAI_SUMMARY_MODEL` | Optional | Server configuration | Override for meeting-summary generation. Defaults to `gpt-4o`. |
| `OPENAI_DECISION_MODEL` | Optional | Server configuration | Override for decision extraction. Defaults to `gpt-4o`. |
| `OPENAI_CHAT_MODEL` | Optional | Server configuration | Override for Ask AI chat. Defaults to `gpt-4o`. |
| `OPENAI_EXTRACTION_MODEL` | Optional | Server configuration | Override for structured meeting/task extraction. Defaults to `gpt-4o-mini`. |
| `MEDIA_ACCESS_SIGNING_SECRET` | Conditional | Server secret | Dedicated HMAC secret for signed recording/transcript media URLs. Falls back to `BETTER_AUTH_SECRET` outside production. |
| `WEBHOOK_ENCRYPTION_KEY` | Required in production | Server secret | Dedicated key used to encrypt outbound webhook subscription secrets. |
| `SLACK_ENCRYPTION_KEY` | Conditional (Required in production when Slack is used) | Server secret | Dedicated AES-256-GCM secret used to encrypt stored Slack webhook URLs and OAuth bot tokens. |
| `SLACK_CREDENTIALS_ENCRYPTION_KEY` | Optional | Server secret | Legacy fallback alias for `SLACK_ENCRYPTION_KEY`. |
| `SLACK_ENCRYPTION_KEY_PREVIOUS` | Optional | Server secret | Comma-separated retired Slack encryption keys accepted read-only during key rotation. |
| `SLACK_OAUTH_STATE_SECRET` | Conditional (Required in production when Slack OAuth is used) | Server secret | Dedicated HMAC secret used to sign Slack OAuth `state` parameters. |
| `SLACK_CLIENT_ID` | Conditional | Server configuration | Slack OAuth App client ID for the Slack channel-picker OAuth flow. |
| `SLACK_CLIENT_SECRET` | Conditional | Server secret | Slack OAuth App client secret paired with `SLACK_CLIENT_ID`. |
| `NGROK_DOMAIN` | Optional | Server configuration | Static ngrok hostname for `npm run dev:webhook`; use a hostname only, without protocol, port, or path. |
| `RESEND_API_KEY` | Conditional for email delivery | Server secret | Resend API key. When unset, email delivery may use the local console/test provider. |
| `EMAIL_FROM` | Conditional for email delivery | Server configuration | Verified sender address passed to Resend. Defaults to the application notifications address if left unset. |
| `EMAIL_UNSUBSCRIBE_SECRET` | Conditional | Server secret | HMAC secret for signed one-click unsubscribe links. Falls back to `BETTER_AUTH_SECRET` outside production; configure explicitly in production. |
| `INNGEST_SIGNING_KEY` | Conditional for deployed Inngest | Server secret | Signing key for the selected Inngest environment. Local Inngest Dev Server does not require it. |
| `NEXT_PUBLIC_APP_URL` | Required | Public | Canonical application origin used by the application. Although it is public, it is configuration rather than a credential. |
| `NODE_ENV` | Automatic | Runtime configuration | Set by Next.js/runtime; do not add a separate deployment secret. Production paths enforce stricter secret requirements. |
| `STREAM_API_KEY` | Unused | Not provisioned | Generic key retained in `env.example`; current source uses the Video- and Chat-specific variables. |
| `STREAM_API_SECRET` | Unused | Not provisioned | Generic secret retained in `env.example`; current source uses the product-specific secrets. |

The current source reads `DATABASE_URL`, the OAuth client pairs, the Stream pairs, OpenAI settings, media/webhook secrets, `NGROK_DOMAIN`, email settings, and `NEXT_PUBLIC_APP_URL` directly or through their application helpers. `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, and `INNGEST_SIGNING_KEY` are consumed by their framework SDKs. The generic `STREAM_API_*` entries are not used.

### Provider compatibility rules

- Use one database URL per environment. Do not point preview or production at a local/development database.
- Use a distinct `BETTER_AUTH_SECRET` for every environment.
- GitHub client ID/secret are a pair from one GitHub OAuth App.
- Google client ID/secret are a pair from one Google OAuth web client.
- Stream Video API key/secret are a pair from one Stream app.
- Stream Chat API key/secret are a pair from one Stream app. Video and Chat may use the same Stream app, but the two key/secret pairs must match the app selected for each product.
- Use an OpenAI key with the required model/access and quota for the selected environment.
- Leave model overrides unset unless a deployment must use a specific model; blank values use the documented defaults.
- Use distinct `MEDIA_ACCESS_SIGNING_SECRET`, `WEBHOOK_ENCRYPTION_KEY`, and `EMAIL_UNSUBSCRIBE_SECRET` values per environment.
- Use the `INNGEST_SIGNING_KEY` from the exact Inngest environment that receives the deployed endpoint.

## 3. Environment-specific matrix

| Variable | Local | Preview | Production |
|---|---|---|---|
| `DATABASE_URL` | Development/test Neon database or local PostgreSQL | Separate preview database/resource | Dedicated production Neon database |
| `BETTER_AUTH_SECRET` | Development-only random secret | Preview-only random secret | Production-only random secret |
| `BETTER_AUTH_URL` | `http://localhost:3000` (or actual local port) | Exact preview HTTPS origin | Exact canonical production HTTPS origin |
| OAuth pairs | Local OAuth app or test app; local callback URLs | Dedicated preview OAuth app when callback domain differs | Dedicated production OAuth app |
| Stream pairs | Development Stream app/test credentials | Separate preview/test Stream app recommended | Dedicated production Stream app |
| `OPENAI_API_KEY` | Development key with safe limits | Preview/test key with safe limits | Production key with quota and access controls |
| OpenAI model overrides | Optional; defaults in `env.example` | Optional preview model overrides | Approved production model overrides |
| `MEDIA_ACCESS_SIGNING_SECRET` | Optional local secret or auth-secret fallback | Preview-only random secret | Dedicated production secret |
| `WEBHOOK_ENCRYPTION_KEY` | Optional for local non-production work | Preview-only random secret | Required production secret |
| `NGROK_DOMAIN` | Static local hostname if already provisioned | Not normally used | Not normally used |
| Email variables | Resend optional; console/test fallback | Preview/test sender and Resend key if enabled | Verified sender and production Resend key |
| `INNGEST_SIGNING_KEY` | Omit for local Dev Server | Preview environment signing key | Production environment signing key |
| `NEXT_PUBLIC_APP_URL` | Exact local origin | Exact preview HTTPS origin | Exact canonical production HTTPS origin |

For preview, use a stable preview domain or a dedicated preview project when possible. If the preview domain changes per deployment, configure the provider callbacks and `BETTER_AUTH_URL` for the exact domain used by that preview deployment.

## 4. Local setup

Copy the template and edit only the values needed for your work:

**macOS/Linux**

```bash
cp env.example .env.local
```

**Windows PowerShell**

```powershell
Copy-Item .\env.example .env.local
```

Generate a placeholder-safe local auth secret:

```bash
openssl rand -base64 32
```

Paste the generated output into `.env.local` as `BETTER_AUTH_SECRET`. Then replace placeholder values in `.env.local` with your own development resources. Never commit `.env.local`.

For Drizzle CLI commands, `drizzle.config.ts` loads `.env`, not Next.js `.env.local`. Supply `DATABASE_URL` explicitly:

**macOS/Linux**

```bash
DATABASE_URL='postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require' npm run db:push
```

**Windows PowerShell**

```powershell
$env:DATABASE_URL = "postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require"
npm run db:push
```

Use a development database. Review the proposed schema changes before applying them.

## 5. Preview and production provisioning

In Vercel, create separate environment-variable sets for Preview and Production. Do not reuse production secrets for preview. Add the values to the matching Vercel environment and redeploy after changes.

For each deployment:

1. Set `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, and `NEXT_PUBLIC_APP_URL`.
2. Add only the OAuth provider pairs that are enabled.
3. Add the Stream Video and/or Chat pairs required by the features being tested.
4. Add `OPENAI_API_KEY` when AI features are enabled.
5. Set model overrides only when the deployment needs to differ from the defaults.
6. Configure `MEDIA_ACCESS_SIGNING_SECRET`, `WEBHOOK_ENCRYPTION_KEY`, and `EMAIL_UNSUBSCRIBE_SECRET` for the applicable production features.
7. Configure Resend with `RESEND_API_KEY` and `EMAIL_FROM` when outbound email is enabled.
8. Add `INNGEST_SIGNING_KEY` for a deployed Inngest environment.
9. Confirm every `NEXT_PUBLIC_*` value is browser-safe.

Use HTTPS origins for preview and production. Set `BETTER_AUTH_URL` and `NEXT_PUBLIC_APP_URL` to the same canonical origin.

## 6. OAuth callback relationships

The callback path is determined by `src/lib/auth.ts` and Better Auth:

| Provider | Callback path |
|---|---|
| GitHub | `/api/auth/callback/github` |
| Google | `/api/auth/callback/google` |
| Slack | `/api/integrations/slack/callback` |

For an origin `https://integra.example.com`, register:

```text
https://integra.example.com/api/auth/callback/github
https://integra.example.com/api/auth/callback/google
```

For local development, the default origin is `http://localhost:3000`, so the callbacks are:

```text
http://localhost:3000/api/auth/callback/github
http://localhost:3000/api/auth/callback/google
```

Provider setup rules:

- The callback URI must exactly match the deployment origin and path.
- GitHub OAuth Apps have a callback URL configured on the app. Use a dedicated app for a different callback domain.
- Google OAuth web clients support authorized redirect URIs; add the exact callback URI for each intended origin.
- Keep the client ID and secret from the same provider app.
- Update callback registrations whenever the canonical origin changes.

## 7. Webhook relationships

### Stream

The Stream webhook route is `/api/webhook`. Register the exact deployed endpoint:

```text
https://integra.example.com/api/webhook
```

The route verifies every event using the server-side Stream Video client initialized from `NEXT_PUBLIC_STREAM_VIDEO_API_KEY` and `STREAM_VIDEO_SECRET_KEY`. It requires `x-signature` and `x-api-key` headers. A Chat webhook signed by a different app secret will fail the Video verifier. Configure the Stream app and webhook signing relationship so the route receives signatures compatible with `STREAM_VIDEO_SECRET_KEY`.

The current route handles `call.session_started`, `call.session_participant_left`, `call.session_ended`, `call.transcription_ready`, `call.recording_ready`, and `message.new`. Configure only the required event types and verify delivery in the Stream dashboard.

### Inngest

The Inngest endpoint is `/api/inngest`. Configure the exact deployed endpoint:

```text
https://integra.example.com/api/inngest
```

Set `INNGEST_SIGNING_KEY` to the key for the Inngest environment that owns this endpoint. Sync the app after deployment and confirm `meetingsProcessing` is discovered. A successful sync does not validate database, OpenAI, or transcript access.

### Media access and outbound webhooks

Configure `MEDIA_ACCESS_SIGNING_SECRET` to sign short-lived recording and transcript media URLs. Use a dedicated secret in production rather than relying on the auth secret fallback.

Configure `WEBHOOK_ENCRYPTION_KEY` before creating encrypted outbound webhook subscriptions in production. Rotating this key may require re-encryption or re-entry of existing webhook secrets.

For local webhook development, run `npm run dev:webhook`. Set `NGROK_DOMAIN` only when using an approved static ngrok hostname; the value must be a hostname such as `example.ngrok-free.app`, with no `https://`, port, or path.

### Email notifications

Set `RESEND_API_KEY` and `EMAIL_FROM` to enable Resend delivery. `EMAIL_FROM` should use a sender/domain verified in the selected Resend account. If `RESEND_API_KEY` is unset, non-production code may fall back to console/test delivery and production behavior will reject the fallback.

Set `EMAIL_UNSUBSCRIBE_SECRET` to a dedicated high-entropy value so signed unsubscribe links remain valid and independent across environments.

## 8. GitHub Actions and workflow configuration

GitHub workflows use repository configuration rather than application `env.example` values.

| Name | Requirement | Scope | Purpose |
|---|---|---|---|
| `COMMUNITY_INVITE_URL` | Optional | GitHub Actions repository variable | Repository variable mapped to `COMMUNITY_INVITE_URL` by issue workflows. If unset, the issue script uses its built-in default URL. |
| `GITHUB_TOKEN` | Automatic | GitHub Actions built-in secret | Provided by GitHub Actions for workflow API calls. Do not create or paste a personal token. |
| `GH_TOKEN` | Automatic | Workflow environment | Set from `${{ secrets.GITHUB_TOKEN }}` for `gh` CLI commands. Do not configure a separate secret. |

The CI build supplies placeholder values for application variables. Those placeholders are only for compilation; they do not validate live providers.

Test/automation-only values:

| Name | Requirement | Scope | Purpose |
|---|---|---|---|
| `TEST_DATABASE_URL` | Required for PostgreSQL tests | Server secret | Test database connection used by `src/modules/agents/__tests__/delete-agent.postgres.test.mjs`. It is intentionally not in `env.example`. |
| `NEXT_TELEMETRY_DISABLED` | Optional CI setting | CI configuration | Disables Next.js telemetry in the CI build job. |
| `POSTGRES_PASSWORD` and `POSTGRES_DB` | Workflow-internal | CI configuration | Hardcoded service-container settings in the agent-deletion test workflow. |

## 9. Secret rotation and revocation

When a secret is exposed or needs rotation:

1. Identify the provider and environment that owns it. Rotate only the affected environment's credential.
2. Create the replacement in the provider dashboard or secret manager.
3. Update the matching Vercel environment or local `.env.local`.
4. Redeploy preview/production so runtime and build processes receive the new value.
5. Verify the affected flow before revoking the old credential.
6. Revoke/delete the old credential in the provider dashboard.
7. Check provider logs and repository history for continued use. Remove exposed values from logs, issues, PRs, and chat.

Rotation relationships:

- `BETTER_AUTH_SECRET`: changing it invalidates existing Better Auth sessions; plan for user sign-out.
- OAuth client secret: rotate in the provider app, update the matching `*_CLIENT_SECRET`, and verify sign-in.
- Stream secret: rotate in the Stream app, update the matching product secret, redeploy, and verify tokens and webhook signatures.
- OpenAI key: revoke the old key in OpenAI, update `OPENAI_API_KEY`, and verify AI requests.
- Media signing secret: rotate `MEDIA_ACCESS_SIGNING_SECRET`, redeploy, and verify newly issued media links; existing links may expire.
- Webhook encryption key: rotate `WEBHOOK_ENCRYPTION_KEY` only with a tested re-encryption and recovery plan for existing outbound subscriptions.
- Email unsubscribe secret: rotate `EMAIL_UNSUBSCRIBE_SECRET`, redeploy, and accept that previously issued unsubscribe links will expire or become invalid.
- Resend credentials: rotate `RESEND_API_KEY` in Resend, update `EMAIL_FROM` only if the verified sender changes, redeploy, and verify delivery.
- Inngest signing key: rotate in the selected Inngest environment, update `INNGEST_SIGNING_KEY`, re-sync, and verify function execution.
- Database URL/password: rotate the database role credential, update `DATABASE_URL`, verify connections, then revoke the old credential.
- GitHub Actions `GITHUB_TOKEN`: never rotate manually. Revoke a leaked personal token if one was mistakenly used, and use the built-in token for workflows.

If a real secret has been committed, rotation alone is insufficient: remove it from the repository history using your organization's approved process and notify the repository maintainers.

## 10. Client-bundle safety

Next.js exposes every `NEXT_PUBLIC_*` variable to browser code. Values in those variables can be inspected by users and should be considered public.

Never place these in a `NEXT_PUBLIC_*` variable:

- `DATABASE_URL`
- `BETTER_AUTH_SECRET`
- OAuth client secrets
- Stream server secrets
- `OPENAI_API_KEY`
- `MEDIA_ACCESS_SIGNING_SECRET`
- `WEBHOOK_ENCRYPTION_KEY`
- `SLACK_ENCRYPTION_KEY`
- `SLACK_ENCRYPTION_KEY_PREVIOUS`
- `SLACK_CREDENTIALS_ENCRYPTION_KEY`
- `SLACK_OAUTH_STATE_SECRET`
- `SLACK_CLIENT_SECRET`
- `RESEND_API_KEY`
- `EMAIL_UNSUBSCRIBE_SECRET`
- `INNGEST_SIGNING_KEY`
- Database passwords
- Access tokens or signing keys

`NEXT_PUBLIC_STREAM_VIDEO_API_KEY`, `NEXT_PUBLIC_STREAM_CHAT_API_KEY`, and `NEXT_PUBLIC_APP_URL` are intentionally public. The public Stream API keys identify the app; they are not substitutes for server secrets.

Before committing, review `git diff`, `git status`, and the generated client bundle for accidental secret values. Do not paste real credentials into documentation, CI logs, issue comments, or PR descriptions.

## 11. Validation

Run the repository audit:

```bash
npm run check:env
```

The script compares `env.example`, direct `process.env` usage in application/test sources, and the variable names documented here. It reports intentionally unused template entries and fails when a source variable is missing from the template or guide without an explicit allowlist.

Review provider callbacks and webhook endpoints after any origin or credential change. A successful build is not proof that external integrations work.
