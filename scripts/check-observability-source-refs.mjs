import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const guidePath = join(root, "docs/operational-observability.md");
const guide = readFileSync(guidePath, "utf8");

const sourceChecks = [
  {
    path: "src/app/api/webhook/route.ts",
    markers: [
      'console.warn("Ask AI is answering without the transcript"',
      'console.error("Failed to send Ask AI message via Stream Chat:',
      "processWebhookOnce",
      'eventType === "call.transcription_ready"',
      "inngest.send",
    ],
  },
  {
    path: "src/inngest/functions.ts",
    markers: [
      "onFailure",
      'console.error("Meeting summary generation failed"',
      'console.error("Meeting decision extraction failed"',
      'status: "completed"',
      'status: "cancelled"',
    ],
  },
  {
    path: "src/modules/meetings/server/procedures.ts",
    markers: [
      "retrySummaryProcessing",
      'console.error("Failed to dispatch meeting summary retry"',
    ],
  },
  {
    path: "src/modules/meetings/server/webhook-events.ts",
    markers: [
      "export function webhookEventId",
      "export async function processWebhookOnce",
      "event.event_id",
      "event.id",
    ],
  },
  {
    path: "src/db/schema.ts",
    markers: [
      '"upcoming"',
      '"active"',
      '"completed"',
      '"processing"',
      '"cancelled"',
    ],
  },
  {
    path: "docs/troubleshooting-faq.md",
    markers: [
      "Stream Webhooks and Ngrok Issues",
      "Inngest Development Server Issues",
    ],
  },
  {
    path: "docs/inngest-workflows.md",
    markers: [
      "meetings/processing",
      "save-summary",
      "onFailure",
    ],
  },
];

const errors = [];

for (const check of sourceChecks) {
  const path = join(root, check.path);
  let source;

  try {
    source = readFileSync(path, "utf8");
  } catch {
    errors.push(`${check.path} is missing`);
    continue;
  }

  for (const marker of check.markers) {
    if (!source.includes(marker)) {
      errors.push(`${check.path} no longer contains expected marker: ${marker}`);
    }
  }

  const guideReference = check.path.replace(/^docs\//, "");
  if (!guide.includes(check.path) && !guide.includes(guideReference)) {
    errors.push(`The guide does not reference ${check.path}`);
  }
}

const requiredGuideSections = [
  "## 1. Current observability map",
  "## 3. Redaction and secrets policy",
  "## 5. Stuck-meeting triage checklist",
  "## 6. Failure-to-database-state map",
  "## 9. Metrics and alerting (proposed)",
];

for (const section of requiredGuideSections) {
  if (!guide.includes(section)) {
    errors.push(`The guide is missing required section: ${section}`);
  }
}

if (errors.length > 0) {
  console.error("Observability source-reference check failed:");
  for (const error of errors) console.error(`- ${error}`);
  process.exitCode = 1;
} else {
  console.log("Observability source-reference check passed.");
}
