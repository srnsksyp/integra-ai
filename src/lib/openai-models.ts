export const openaiModels = {
  summary: process.env.OPENAI_SUMMARY_MODEL?.trim() || "gpt-4o",
  translation: process.env.OPENAI_TRANSLATION_MODEL?.trim() || "gpt-4o-mini",
  decision: process.env.OPENAI_DECISION_MODEL?.trim() || "gpt-4o",
  chat: process.env.OPENAI_CHAT_MODEL?.trim() || "gpt-4o",
  extraction: process.env.OPENAI_EXTRACTION_MODEL?.trim() || "gpt-4o-mini",
} as const;
