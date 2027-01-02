# 🤖 Integra.AI

Integra.AI is an intelligent video calling platform powered by AI agents.

These agents assist users during meetings with real-time responses, generate post-meeting summaries, and provide insights — automating the entire meeting lifecycle using the OpenAI Realtime API, Stream SDK, and Inngest for workflow automation.

## 📸 Screenshots

![Integra.AI Dashboard](/public/image.png)

## 🚀 Features

- 🤖 AI-powered video calls with custom agents
- 📞 Real-time video and chat using Stream SDK
- 📝 Automatic meeting summaries and transcripts
- 🔍 Smart transcript search and video playback
- 🔐 Authentication with Better Auth
- 📱 Mobile-responsive design
- ⚙️ Background jobs with Inngest

## 🛠️ Tech Stack

- **Frontend:** Next.js 15.3.8, TypeScript, Tailwind CSS, ShadCN/UI
- **Backend:** Inngest (serverless event orchestration)
- **AI:** OpenAI Realtime API for live voice conversations, connected to Stream Video through the server-side `connectOpenAi` integration; agent instructions are applied with `updateSession`.
- **Video SDK:** Stream SDK
- **Database:** Neon / PostgreSQL
- **Authentication:** Better Auth
- **Deployment:** Vercel

## 📁 Project Structure

```text
src/
  app/          # App Router pages, layouts, and API routes
  components/   # Shared application components and UI primitives
  db/           # Drizzle client and PostgreSQL schema
  hooks/        # Shared React hooks
  inngest/      # Inngest client and background functions
  lib/          # Authentication, Stream clients, and shared utilities
  modules/      # Feature modules: agents, auth, call, dashboard, home, meetings
  trpc/         # tRPC initialization, routers, server and browser clients
```

For procedure inputs, authorization, return shapes, errors, and client examples, see the [tRPC API Reference](docs/trpc-api-reference.md).

For a step-by-step production setup on Vercel with Neon, Better Auth/OAuth, Stream webhooks, and Inngest Cloud, see the [Production Deployment Guide](docs/deployment.md).

For log locations, correlation data, redaction, stuck-meeting triage, incident severity, and proposed metrics/alerting, see the [Operational Observability and Incident Runbook](docs/operational-observability.md).

## âš™ï¸ Environment Variables

The repository includes an `env.example` template in the project root. Copy it to `.env.local`.

**Windows PowerShell**

```powershell
Copy-Item .\env.example .env.local
```

**macOS / Linux**

```bash
cp env.example .env.local
```

Replace the placeholders with your own development values. Next.js loads `.env.local` when running the application.

### Core Variables

These variables are required for the application or the corresponding feature. Configure Stream and OpenAI credentials when using those integrations.

| Variable | Requirement and purpose | Where to get it / expected value |
|---|---|---|
| `DATABASE_URL` | Required. Connects the application and Drizzle to PostgreSQL for application data. | Copy a PostgreSQL connection URL from your Neon project. The template shows the `postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require` form; retain the SSL requirement. |
| `BETTER_AUTH_SECRET` | Required for authentication; used by Better Auth to sign and authenticate sessions. | Generate a long, random secret for local development. The template value is only a placeholder. |
| `BETTER_AUTH_URL` | Required for authentication; the base URL of this application. | Set to an absolute local URL, normally `http://localhost:3000`. If the application uses another port, use that origin instead. |
| `OPENAI_API_KEY` | Required for the AI meeting agent and OpenAI-powered summary processing. | Create an API key in your OpenAI account. Treat it as a server-side secret. |
| `NEXT_PUBLIC_STREAM_VIDEO_API_KEY` | Required for Stream Video meetings; public client API key. | Copy the API key for your Stream application. The `NEXT_PUBLIC_` prefix makes this value available in browser code. |
| `STREAM_VIDEO_SECRET_KEY` | Required for server-side Stream Video operations, including token generation and webhook signature verification. | Copy the matching server-side secret for the same Stream application. Keep it private. |
| `NEXT_PUBLIC_STREAM_CHAT_API_KEY` | Required for the Stream Chat client. | Copy the API key for your Stream application. This value is exposed to browser code. |
| `STREAM_CHAT_SECRET_KEY` | Required for server-side Stream Chat operations and token generation. | Copy the matching server-side secret for the same Stream application. Keep it private. |

### Drizzle CLI Environment Configuration

The application's database client uses Drizzle's Neon HTTP driver.

`drizzle.config.ts` uses `dotenv/config`, which reads `.env` by default rather than Next.js's `.env.local`.

For Drizzle CLI commands such as `npm run db:push` and `npm run db:studio`, make `DATABASE_URL` available in the shell.

**Windows PowerShell**

```powershell
$env:DATABASE_URL = "postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require"
npm run db:push
```

**macOS / Linux**

```bash
DATABASE_URL='postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require' npm run db:push
```

Use your own Neon URL instead of the example. These commands apply the Drizzle schema to the database. Use a development database, not production data.

### Optional OAuth Variables

OAuth is optional. For email/password-only local development, leave all OAuth variables unset—the social sign-in buttons are hidden automatically on `/sign-in` and `/sign-up`.

Google and GitHub OAuth providers are enabled **conditionally** via `getOAuthProviderConfiguration` in `src/lib/oauth-providers.ts` (used by `src/lib/auth.ts` and the `/sign-in` and `/sign-up` pages). Values are trimmed, and a provider is enabled and shown in the UI only when both its client ID and client secret are set. If only one variable is set for a provider, an `[auth]` warning is logged when `src/lib/auth.ts` loads, and that provider remains disabled.

| Variable | Requirement and purpose | Where to get it / expected value |
|---|---|---|
| `GITHUB_CLIENT_ID` | Optional; identifies the GitHub OAuth app used for GitHub sign-in. | Create an OAuth App in GitHub Developer Settings and copy its client ID. |
| `GITHUB_CLIENT_SECRET` | Optional; secret used by the GitHub OAuth app for sign-in. | Generate or copy the secret for that same OAuth App. Keep it private. |
| `GOOGLE_CLIENT_ID` | Optional; identifies the Google OAuth client used for Google sign-in. | Create an OAuth client in Google Cloud Console and copy its client ID. |
| `GOOGLE_CLIENT_SECRET` | Optional; secret used by the Google OAuth client for sign-in. | Copy the secret for that same OAuth client. Keep it private. |

The registered callback URLs for the default local port are:

- **GitHub:** `http://localhost:3000/api/auth/callback/github`
- **Google:** `http://localhost:3000/api/auth/callback/google`

See [Environment Configuration & Troubleshooting](CONTRIBUTING.md#environment-configuration--troubleshooting) for provider dashboard locations and port guidance.

### Other Entries in `env.example`

| Variable | Status and purpose |
|---|---|
| `NEXT_PUBLIC_APP_URL` | Supporting setting for server-side tRPC requests. Set to the application origin, normally `http://localhost:3000`, and update it when using a different port. |
| `INNGEST_SIGNING_KEY` | Optional template entry for Inngest signing; it is not directly read by application source. The local Inngest development workflow is documented below. |
| `STREAM_API_KEY` and `STREAM_API_SECRET` | Optional but unused by the current application source. The Video- and Chat-specific variables above are the ones used by the application. |

### Environment Variable Security

- Variables prefixed with `NEXT_PUBLIC_` are exposed to the browser. Use them only for public values.
- Never expose server secrets, API secrets, database credentials, or signing keys through `NEXT_PUBLIC_` variables.
- Keep `.env.local` private and never commit it to Git.
- The repository's `.gitignore` excludes environment files using the `.env*` pattern.
- Always review `git status` before staging or committing files to ensure that no secrets or local environment files are included.

## 🚀 Development Flow

### Prerequisites

Install the following tools:

- Git
- Node.js
- npm

### Clone the Repository

Clone the repository and enter its directory:

```bash
git clone https://github.com/srnsksyp/integra-ai.git
cd integra-ai
```

### Install Dependencies

The project uses npm and declares React 19. Install dependencies using the peer-dependency compatibility flag used by this repository:

```bash
npm install --legacy-peer-deps
```

### Run Tests

The TypeScript unit tests use Node's built-in test runner with the repository's
`tsx` development dependency. Use Node.js 22.22.0 or newer. After installing
dependencies, run the full maintained `*.test.ts` suite with:

```bash
npm test
```

To run an individual supported suite:

```bash
npm run test:call-duration
npm run test:decision-items
```

These commands run only their respective focused test files; `npm test` runs
all matching TypeScript test files under `src/**/__tests__`.

### Start the Next.js Application

Start the local development server:

```bash
npm run dev
```

The application normally runs at:

[http://localhost:3000](http://localhost:3000)

### Local Stream Webhook Testing

For local Stream webhook testing, ngrok is required because Stream must send requests to a publicly reachable HTTPS URL. It cannot directly reach your local `localhost` address.

To use a static domain assigned to your ngrok account, set the hostname in `.env.local`:

```dotenv
NGROK_DOMAIN=your-domain.ngrok-free.app
```

Leave it blank to let ngrok choose the forwarding URL. A shell variable takes precedence over `.env.local`, which takes precedence over `.env`.

With the application running on port `3000`, start the tunnel in another terminal:

```bash
npm run dev:webhook
```

Copy ngrok's HTTPS forwarding URL and configure the Stream Dashboard endpoint as:

```text
https://<ngrok-domain>/api/webhook
```

The tunnel URL may change when restarted, so update the dashboard endpoint when necessary.

See [Stream Webhook & Local Tunneling Setup](CONTRIBUTING.md#stream-webhook--local-tunneling-setup) for prerequisites, supported events, security details, and troubleshooting.

### Local Inngest Development

When testing Inngest workflows locally, run the Next.js application and the Inngest Dev Server in **separate terminals**:

1. Start the Next.js server (`npm run dev`), which exposes the Inngest endpoint at `http://localhost:3000/api/inngest`.
2. In a second terminal, start the Inngest Dev Server:

```bash
npx inngest-cli@latest dev
```

Open the Inngest Dev UI at [http://localhost:8288](http://localhost:8288) to verify registered functions, send test `meetings/processing` events, and inspect step runs.

See [Inngest Background Event Processing and Summarizer Workflow](docs/inngest-workflows.md) for the full workflow, failure handling, retry safeguards, and local event simulation guide.

### Database Setup

Integra.AI uses [Drizzle ORM](https://orm.drizzle.team/) with Neon
PostgreSQL. The schema is defined in
[`src/db/schema.ts`](src/db/schema.ts), and
[`drizzle.config.ts`](drizzle.config.ts) configures the Drizzle Kit CLI.
For table definitions, relationships, cascade behavior, and safe schema
workflows, see [Database Architecture & Drizzle ORM in CONTRIBUTING.md](CONTRIBUTING.md#database-architecture--drizzle-orm).

Set `DATABASE_URL` to your Neon PostgreSQL connection string in `.env.local`
for the application.

Use the URL supplied by Neon, including its SSL configuration. The template uses `sslmode=require`.

The application uses the Neon HTTP driver and does not configure a `pg.Pool` or application-level pool size.

With `DATABASE_URL` available to Drizzle Kit, run these existing database
commands:

```bash
npm run db:push
npm run db:studio
```

`db:push` synchronizes the schema with the database selected by
`DATABASE_URL`; `db:studio` opens Drizzle Studio to inspect its records. See
[Drizzle CLI Environment Configuration](#drizzle-cli-environment-configuration)
for how to provide the URL to CLI commands.

### Start and Verify the Application

Start the local development server:

```bash
npm run dev
```

## 📦 Additional Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Starts the Next.js development server. |
| `npm run build` | Creates a production build. |
| `npm run start` | Starts the production server. |
| `npm run lint` | Runs the configured lint command. |
| `npm run db:push` | Applies the Drizzle schema to the database. |
| `npm run db:studio` | Opens Drizzle Studio. |
| `npm run dev:webhook` | Starts ngrok on port 3000 using `NGROK_DOMAIN` if set. |
| `npm test` | Runs all maintained TypeScript test files under `src/**/__tests__`. |
| `npm run test:call-duration` | Runs the call-duration tests. |
| `npm run test:decision-items` | Runs the meeting decision-items tests. |

## 🧠 How It Works

1. **AI Agent Creation:** Users create an agent and define its role and instructions.
2. **Video Meeting:** Stream Video provides the real-time meeting and participant infrastructure.
3. **Live AI Agent:** When a meeting starts, the Stream webhook reaches `/api/webhook`. The handler loads the meeting's agent, connects it through `streamVideo.video.connectOpenAi`, and applies its saved instructions with `updateSession`.
4. **Post-Meeting Automation:** Stream lifecycle events trigger Inngest processing for transcripts, summaries, and related tasks.
5. **Storage:** Meeting data, transcripts, and recordings are stored by the application's backend.

## 📚 Documentation

- [Home dashboard analytics](docs/dashboard-analytics.md) covers meeting metrics, PostgreSQL aggregations, and Recharts visualizations.
- **Stream Integration Guide:** [Stream Video and Chat SDK Integration](docs/stream-integration.md) — credentials, tokens, providers, webhooks, and local setup.
- **Inngest Workflows:** [Inngest Background Event Processing and Summarizer Workflow](docs/inngest-workflows.md) — client setup, `meetings/processing` workflow steps, failure handling, manual retries, and local event simulation.
- **Risk and Blocker Detection:** [Meeting Risk & Blocker Detection and Alert Preferences](docs/risk-and-blocker-detection.md) — categories, conservative severity caps, transcript evidence verification, deduplication keys, alert preferences, and failure isolation.
- **Email Notifications:** [Email Notification Preferences, Digests, and Reminders](docs/email-notifications.md) — opt-in settings, email transport, notification workflows, and secure unsubscribe handling.
- **Media Access Policies:** [Signed Recording & Transcript Access Policies](docs/media-access-policies.md) — per-meeting policies, HMAC signing & rotation, `hasRecording`/`hasTranscript` redaction, proxy route headers, and troubleshooting.
- **App Router and Hydration:** [Next.js App Router Routes and RSC Hydration](docs/app-router-and-hydration.md) — route map, layout hierarchy, and server/client query hydration patterns.
- **Transcript and Playback:** [Transcript and Recording Playback](docs/transcript-and-playback.md) — transcript retrieval, timestamp formatting, speaker filtering, and playback synchronization.
- **Architecture Guide:** [Project Architecture and Module Layout](docs/architecture.md).
- **Authentication Guide:** [Better Auth Authentication and Sessions](docs/authentication.md) — configuration, client flows, protected tRPC procedures, sessions, and local setup.
- **Live-agent details:** [Live AI Agent and OpenAI Realtime Architecture](CONTRIBUTING.md#live-ai-agent-and-openai-realtime-architecture).
- **tRPC API Reference:** [tRPC API Reference](docs/trpc-api-reference.md).
- **Outbound Webhooks:** [Outbound Webhook Subscriptions, Payloads, and Signature Verification](docs/outbound-webhooks.md) — subscription setup, lifecycle event payloads, delivery headers, HMAC-SHA256 verification, retries, and security.
- **Bulk Actions & Speaker Analytics:** [Bulk Meeting Actions and Speaker Talk-Time Analytics](docs/bulk-actions-and-speaker-analytics.md) — `MAX_BULK_MEETING_IDS`, `getSelectionResetKey`, `confirmPermanentDelete`, `requestManualMeetingDeletion` routing, `meetings.getSpeakerAnalytics` API, and media access audit invariants.

## 🛠️ Troubleshooting

For common setup and development issues, see the [Troubleshooting & FAQ](docs/troubleshooting-faq.md).
