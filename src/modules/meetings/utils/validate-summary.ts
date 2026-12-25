import {Message} from "@inngest/agent-kit";

export function validateSummary(output: Message[]) {
  if (
    !output[0] ||
    output[0].type !== "text" ||
    output[0].content !== "string" ||
    !output[0].content.trim()
  ) {
    throw new Error("Summarizer returned empty or invalid output");
  }
}
