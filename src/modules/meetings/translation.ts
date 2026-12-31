export const TRANSLATION_LANGUAGES = [
  { code: "en", label: "English", rtl: false },
  { code: "es", label: "Spanish", rtl: false },
  { code: "hi", label: "Hindi", rtl: false },
  { code: "fr", label: "French", rtl: false },
  { code: "de", label: "German", rtl: false },
  { code: "pt", label: "Portuguese", rtl: false },
  { code: "ja", label: "Japanese", rtl: false },
  { code: "ar", label: "Arabic", rtl: true },
] as const;
export const TRANSLATION_LANGUAGE_CODES = TRANSLATION_LANGUAGES.map((l) => l.code) as unknown as readonly ["en", "es", "hi", "fr", "de", "pt", "ja", "ar"];
export type TranslationLanguageCode = (typeof TRANSLATION_LANGUAGES)[number]["code"];
export type TranslationStatus = "pending" | "processing" | "completed" | "failed";
export interface TranslationSourceSegment { speaker_id: string; type: string; text: string; start_ts: number; stop_ts: number; }
export interface TranslatedSegment extends TranslationSourceSegment { originalText: string; }
export const TRANSLATION_STALE_MS = 15 * 60 * 1000;
export function isTranslationLanguageCode(v: unknown): v is TranslationLanguageCode { return typeof v === "string" && TRANSLATION_LANGUAGES.some((l) => l.code === v); }
export function getTranslationLanguage(code: TranslationLanguageCode) { return TRANSLATION_LANGUAGES.find((l) => l.code === code) ?? TRANSLATION_LANGUAGES[0]; }
export function chunkTranslationSegments<T extends { text: string }>(segments: T[], maxChars = 10000, maxSegments = 32) {
  const chunks: { index: number; segment: T }[][] = []; let current: { index: number; segment: T }[] = []; let chars = 0;
  segments.forEach((segment, index) => { const size = segment.text.length; if (current.length && (current.length >= maxSegments || chars + size > maxChars)) { chunks.push(current); current = []; chars = 0; } current.push({ index, segment }); chars += size; });
  if (current.length) chunks.push(current); return chunks;
}
function stripFence(raw: string) { return raw.trim().replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "").trim(); }
function extractJson(raw: string) { const cleaned = stripFence(raw); const start = cleaned.search(/[\[{]/); const end = Math.max(cleaned.lastIndexOf("}"), cleaned.lastIndexOf("]")); return start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned; }
export function parseTranslatedBatch(raw: string, expectedIndices: number[], allowBlankIndices: Iterable<number> = []): Map<number, string> {
  const allowBlank = new Set(allowBlankIndices);
  let parsed: unknown; try { parsed = JSON.parse(extractJson(raw)); } catch { throw new Error("Translation response was not valid JSON."); }
  const items = Array.isArray(parsed) ? parsed : (parsed as { segments?: unknown })?.segments;
  if (!Array.isArray(items)) throw new Error("Translation response did not contain segments.");
  const expected = new Set(expectedIndices); const result = new Map<number, string>();
  for (const item of items) { const index = (item as { index?: unknown })?.index; const text = (item as { text?: unknown })?.text;
    if (typeof index !== "number" || !Number.isInteger(index) || !expected.has(index) || result.has(index) || typeof text !== "string" || (!text.trim() && !allowBlank.has(index))) throw new Error("Translation response had invalid segment alignment.");
    result.set(index, text.trim()); }
  if (result.size !== expected.size) throw new Error("Translation response missed segments."); return result;
}
export function parseTranslatedSummary(raw: string): string {
  let text = raw.trim(); const candidate = stripFence(text);
  if (candidate.startsWith("{")) { try { const parsed = JSON.parse(candidate) as { summary?: unknown }; if (typeof parsed.summary === "string") text = parsed.summary; } catch {} }
  text = text.trim(); if (!text) throw new Error("Translated summary was empty."); return text;
}
export function mergeTranslatedSegments(original: TranslationSourceSegment[], translated: Map<number, string>): TranslatedSegment[] {
  return original.map((segment, index) => { const text = translated.get(index); if (text === undefined || (!text.trim() && segment.text.trim())) throw new Error("Missing translated segment."); return { ...segment, text, originalText: segment.text }; });
}
export function isReusableTranslation(row: { status: string; sourceHash: string } | null, sourceHash: string) { return !!row && row.status === "completed" && row.sourceHash === sourceHash; }
export function isStaleTranslation(row: { status: string; updatedAt: Date | string }, now = Date.now()) { return (row.status === "pending" || row.status === "processing") && now - new Date(row.updatedAt).getTime() > TRANSLATION_STALE_MS; }
export function hasTranslationAlignment(original: TranslationSourceSegment[], translated: TranslatedSegment[]) {
  return original.length === translated.length && original.every((s, i) => { const t = translated[i]; return !!t && t.speaker_id === s.speaker_id && t.start_ts === s.start_ts && t.stop_ts === s.stop_ts && t.originalText === s.text && (!s.text.trim() || !!t.text.trim()); });
}
