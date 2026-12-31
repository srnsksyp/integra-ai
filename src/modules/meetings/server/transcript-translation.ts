
import { createHash } from "node:crypto";
import type { TranslationSourceSegment } from "../translation";
export function computeTranslationSourceHash(segments: TranslationSourceSegment[], summary: string | null) {
  return createHash("sha256").update(JSON.stringify({ segments: segments.map((s) => [s.speaker_id, s.type, s.text, s.start_ts, s.stop_ts]), summary: summary ?? null })).digest("hex");
}
