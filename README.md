# ðŸ¤– Integra.AI

**Integra.AI** is an intelligent video calling platform powered by AI agents.
These agents assist users during meetings with real-time responses, generate post-meeting summaries, and provide insights â€” automating the entire meeting lifecycle using **OpenAI Realtime API**, **Stream SDK**, and **Inngest** for workflow automation.

## ðŸ“¸ Screenshots

![Integra.AI Dashboard](/public/image.png)

## ðŸš€ Features

- ðŸ¤– AI-powered video calls with custom agents
- ðŸ“ž Real-time video & chat using Stream SDK
- ðŸ“ Automatic meeting summaries & transcripts
- ðŸ” Smart transcript search & video playback
- ðŸ” Authentication with Better Auth
- ðŸ“± Mobile responsive design
- âš™ï¸ Background jobs with Inngest

## ðŸ› ï¸ Tech Stack

- **Frontend:** Next.js 15.3.8, TypeScript, Tailwind CSS, ShadCN/UI
- **Backend:** Inngest (serverless event orchestration)
- **AI:** OpenAI Realtime API for live voice conversations, connected to Stream Video through the server-side `connectOpenAi` integration; agent instructions are applied with `updateSession`.
- **Video SDK:** Stream SDK
- **Database:** Neon / PostgreSQL
- **Authentication:** Better Auth
- **Deployment:** Vercel

## ðŸ“ Project Structure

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

For procedure inputs, authorization, return shapes, errors, and client examples,
see the [tRPC API Reference](docs/trpc-api-reference.md).

For a step-by-step production setup on Vercel with Neon, Better Auth/OAuth, Stream webhooks, and Inngest Cloud, see the [Production Deployment Guide](docs/deployment.md).

## âš™ï¸ Environment Variables

The repository includes an [`env.example`](env.example) template in the project root. Copy it to `.env.local`:

**Windows PowerShell**

```powershell
Copy-Item .\env.example .env.local
```

**macOS / Linux**

```bash
cp env.example .env.local
```

Replace placeholders with your own development values. Next.js loads `.env.local` when running the application. Do not commit this file or put secrets in `NEXT_PUBLIC_*` variables.

### Core variables

These are required for the application or the named feature. Configure Stream and OpenAI credentials when using those integrations.

| Variable | Requirement and purpose | Where to get it / expected value |
|---|---|---|
| `DATABASE_URL` | Required. Connects the application and Drizzle to PostgreSQL for application data. | Copy a PostgreSQL connection URL from your Neon project. The template shows the `postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require` form; retain the SSL requirement. |
| `BETTER_AUTH_SECRET` | Required for authentication; used by Better Auth to sign/authenticate sessions. | Generate a long, random secret for local development. The template value is only a placeholder. |
| `BETTER_AUTH_URL` | Required for authentication; the base URL of this app. | Set to an absolute local URL, normally `http://localhost:3000`. If the app uses another port, use that origin instead. |
| `OPENAI_API_KEY` | Required for the AI meeting agent and OpenAI-powered summary processing. | Create an API key in your OpenAI account; treat it as a server-side secret. |
| `NEXT_PUBLIC_STREAM_VIDEO_API_KEY` | Required for Stream Video meetings; public client API key. | Copy the API key for your Stream app. The `NEXT_PUBLIC_` prefix makes this value available in browser code. |
| `STREAM_VIDEO_SECRET_KEY` | Required for server-side Stream Video operations, including token generation and webhook signature verification. | Copy the matching server-side secret for the same Stream app. Keep it private. |
| `NEXT_PUBLIC_STREAM_CHAT_API_KEY` | Required for the Stream Chat client. | Copy the API key for the Stream app; this value is exposed to browser code. |
| `STREAM_CHAT_SECRET_KEY` | Required for server-side Stream Chat operations and token generation. | Copy the matching server-side secret for the same Stream app. Keep it private. |

The app's database client uses Drizzle's Neon HTTP driver. `drizzle.config.ts` uses `dotenv/config`, which reads `.env` by default rather than Next.js's `.env.local`. For Drizzle CLI commands such as `npm run db:push` and `npm run db:studio`, make `DATABASE_URL` available in the shell:

**Windows PowerShell**

```powershell
$env:DATABASE_URL = "postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require"
npm run db:push
```

**macOS / Linux**

```bash
DATABASE_URL='postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require' npm run db:push
```

Use your own Neon URL in place of the example. This command applies the Drizzle schema to the database; use a development database, not production data.

### Optional OAuth variables

OAuth is optional if you use the application's email-and-password sign-in instead. To enable either social sign-in provider, configure both variables for that provider in [`src/lib/auth.ts`](src/lib/auth.ts).

| Variable | Requirement and purpose | Where to get it / expected value |
|---|---|---|
| `GITHUB_CLIENT_ID` | Optional; identifies the GitHub OAuth app used for GitHub sign-in. | Create an OAuth App in GitHub Developer Settings and copy its client ID. |
| `GITHUB_CLIENT_SECRET` | Optional; secret used by the GitHub OAuth app for sign-in. | Generate/copy the secret for that same OAuth App; keep it private. |
| `GOOGLE_CLIENT_ID` | Optional; identifies the Google OAuth client used for Google sign-in. | Create an OAuth client in Google Cloud Console and copy its client ID. |
| `GOOGLE_CLIENT_SECRET` | Optional; secret used by the Google OAuth client for sign-in. | Copy the secret for that same OAuth client; keep it private. |

The registered callback URLs for the default local port are `http://localhost:3000/api/auth/callback/github` and `http://localhost:3000/api/auth/callback/google`. See [Environment Configuration & Troubleshooting](CONTRIBUTING.md#environment-configuration--troubleshooting) for provider dashboard locations and port guidance.

### Other entries in `env.example`

| Variable | Status and purpose |
|---|---|
| `NEXT_PUBLIC_APP_URL` | Supporting setting for server-side tRPC requests; set it to the application origin (normally `http://localhost:3000`) and update it when using a different port. |
| `INNGEST_SIGNING_KEY` | Optional template entry for Inngest signing; it is not directly read by application source. The local Inngest development workflow is documented below. |
| `STREAM_API_KEY` and `STREAM_API_SECRET` | Optional but unused by the current application source. The Video- and Chat-specific variables above are the ones used by the app. |

**Security notes:**
- Variables prefixed with `NEXT_PUBLIC_` are exposed to the browser. Use them only for public values.
- Never expose server secrets, API secrets, database credentials, or signing keys through `NEXT_PUBLIC_` variables.
- Keep `.env.local` private and never commit it to Git. The current `.gitignore` does not exclude environment files, so check `git status` before staging files and make sure `.env.local` is not included in a commit.

## ðŸš€ Development Flow

### Prerequisites and dependency installation

Install Git, Node.js, and npm. Clone the repository and enter its directory:

```bash
git clone https://github.com/shashankkshyp/integra-ai.git
cd integra-ai
```

The project uses npm and declares React 19; install dependencies with the peer-dependency compatibility flag used by this repository:

Start the Next.js app:

```bash
npm run dev
```

For local Stream webhook testing, ngrok is required because Stream must send requests to a publicly reachable HTTPS URL; it cannot reach your local `localhost` address. With the app running on port `3000`, start a tunnel in another terminal:

```bash
ngrok http 3000
```

Copy ngrok's HTTPS forwarding URL and configure the Stream Dashboard endpoint as `https://<ngrok-domain>/api/webhook`. The tunnel URL may change when restarted, so update the dashboard endpoint when it does.

The `npm run dev:webhook` script runs `node init` and starts ngrok on port `3000` using the static domain configured in `package.json`. Replace that domain with your own ngrok static domain before using the script; it does not start the Next.js app. See [Stream Webhook & Local Tunneling Setup](CONTRIBUTING.md#stream-webhook--local-tunneling-setup) for prerequisites, supported events, security details, and troubleshooting.

When testing Inngest workflows locally, start the Inngest development server separately:

```bash
npx inngest-cli@latest dev
```

Set `DATABASE_URL` to your Neon PostgreSQL connection string in `.env.local` for the application. Use the URL supplied by Neon, including its SSL configuration (the template uses `sslmode=require`). The application uses the Neon HTTP driver and does not configure a `pg.Pool` or application-level pool size.

Run `npm run db:push` with `DATABASE_URL` available in the shell as shown above to apply the Drizzle schema.

### Start and verify the application

Start the local development server:

```bash
npm run dev
```

## ðŸ“¦ Installation

Only run these when working on webhooks or Inngest workflows:

```bash
npm run dev:webhook
npx inngest-cli@latest dev
```

The webhook command requires the ngrok static domain configured in `package.json`. The Inngest development server is needed when working with Inngest workflows.

### Additional Commands

```bash
npm run db:studio
npm run build
npm run start
```

For `dev:webhook` to work, configure your own ngrok static domain in the `dev:webhook` script in `package.json`.

## ðŸ§  How It Works

- **AI Agent Creation:** Users create an agent and define its role and instructions.
- **Video Meeting:** Stream Video provides the real-time meeting and participant infrastructure.
- **Live AI Agent:** When a meeting starts, the Stream webhook reaches `/api/webhook`. The handler loads the meeting's agent, connects it through `streamVideo.video.connectOpenAi`, and applies its saved instructions with `updateSession`.
- **Post-Meeting Automation:** Stream lifecycle events trigger Inngest processing for transcripts, summaries, and related tasks.
- **Storage:** Meeting data, transcripts, and recordings are stored by the application's backend.

- **Stream Integration Guide:** See [Stream Video and Chat SDK Integration](docs/stream-integration.md) for credentials, tokens, providers, webhooks, and local setup.
- **App Router and Hydration:** See [Next.js App Router Routes and RSC Hydration](docs/app-router-and-hydration.md) for the route map, layout hierarchy, and server/client query hydration patterns.
- **Architecture Guide:** See [Project Architecture and Module Layout](docs/architecture.md).
- **Live-agent details:** See [Live AI Agent and OpenAI Realtime Architecture](CONTRIBUTING.md#live-ai-agent-and-openai-realtime-architecture) in the contributor guide.

## ðŸ› ï¸ Troubleshooting

For common setup and development issues, see the [Troubleshooting & FAQ](docs/troubleshooting-faq.md).
