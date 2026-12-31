import { createHash } from "node:crypto";
import { redactPiiText } from "@/lib/pii-redaction";
import { buildMeetingAgentInstructions } from "../utils/build-meeting-agent-instructions";

export interface LiveChatContext {
  agentId: string;
  agentName: string;
  instructions: string;
  meetingName: string;
  agenda: string | null;
}

interface ReplyDependencies {
  authorize: () => Promise<LiveChatContext | null>;
  reserve: (key: string) => Promise<"allow" | "notify" | "skip">;
  claim: (key: string) => Promise<boolean>;
  generate: (messages: { role: "system" | "user"; content: string }[]) => Promise<string | null>;
  send: (context: LiveChatContext, text: string, id: string) => Promise<unknown>;
}

export async function processLiveChatReply(
  input: { meetingId: string; messageId: string; text: string },
  deps: ReplyDependencies,
) {
  if (!input.messageId || !input.text.trim()) return "skipped";
  const context = await deps.authorize();
  if (!context) return "skipped";

  // Identical provider message IDs deduplicate even when delivery IDs differ.
  const key = "live-chat:" + createHash("sha256")
    .update(JSON.stringify([input.meetingId, input.messageId])).digest("hex");
  const decision = await deps.reserve(key);
  if (decision === "skip") return "limited";

  const current = await deps.authorize();
  if (!current || current.agentId !== context.agentId) return "skipped";
  // Never release this claim after invoking the model: a timeout/failed send
  // cannot safely prove that the provider did not charge for the completion.
  if (!(await deps.claim(key))) return "duplicate";

  let reply: string | null;
  if (decision === "notify") {
    reply = "You've reached the Ask AI limit for this meeting. Please try again later.";
  } else {
    const instructions = buildMeetingAgentInstructions(
      current.instructions + "\nAnswer live text questions concisely. Do not claim access to live audio or transcripts.",
      current.meetingName,
      current.agenda,
    );
    reply = await deps.generate([
      { role: "system", content: redactPiiText(instructions) },
      { role: "user", content: redactPiiText(input.text).slice(0, 4000) },
    ]);
  }
  if (!reply) return "empty";
  const latest = await deps.authorize();
  if (!latest || latest.agentId !== current.agentId) return "skipped";
  await deps.send(latest, redactPiiText(reply).slice(0, 4000), key.replace(":", "-"));
  return decision === "notify" ? "limited" : "sent";
}
