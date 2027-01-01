export const EMBEDDING_DIMENSION = 1536;
export const MAX_PASSAGES_PER_SOURCE = 64;
export const MAX_PASSAGE_CHARS = 4000;

export function normalizeVector(vector: readonly number[]): number[] {
  if (!vector.length || vector.some(value => !Number.isFinite(value))) return [];
  const norm = Math.hypot(...vector);
  return norm > 0 && Number.isFinite(norm) ? vector.map(value => value / norm) : [];
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  const left = normalizeVector(a), right = normalizeVector(b);
  if (!left.length || !right.length) return 0;
  return Math.max(-1, Math.min(1, left.reduce((sum, value, index) => sum + value * right[index], 0)));
}

export function chunkSummary(text: string): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean)
    .flatMap(word => word.match(/.{1,4000}/gu) ?? []);
  const chunks: string[] = [];
  let i = 0;
  while (i < words.length && chunks.length < MAX_PASSAGES_PER_SOURCE) {
    let end = i;
    let length = 0;
    while (end < words.length && end - i < 220 && length + words[end].length + (end > i ? 1 : 0) <= MAX_PASSAGE_CHARS) {
      length += words[end].length + (end > i ? 1 : 0);
      end++;
    }
    if (end === i) end++;
    chunks.push(words.slice(i, end).join(" "));
    if (end === words.length) break;
    i = Math.max(i + 1, end - Math.min(40, Math.floor((end - i) / 2)));
  }
  return chunks;
}

export type SearchPassage = { kind: "summary" | "transcript"; excerpt: string; timestamp: number | null };

export function chunkTranscript(items: readonly { text?: string; start_ts?: number; stop_ts?: number }[]): SearchPassage[] {
  const passages: SearchPassage[] = [];
  for (const item of items) {
    if (typeof item.text !== "string" || typeof item.start_ts !== "number" ||
      !Number.isFinite(item.start_ts) || item.start_ts < 0 ||
      typeof item.stop_ts !== "number" || !Number.isFinite(item.stop_ts) || item.stop_ts <= item.start_ts) continue;
    for (const excerpt of chunkSummary(item.text)) {
      const previous = passages.at(-1);
      if (previous && previous.excerpt.length + excerpt.length + 1 <= MAX_PASSAGE_CHARS &&
          previous.excerpt.split(/\s+/).length + excerpt.split(/\s+/).length <= 220 &&
          item.start_ts / 1000 - previous.timestamp! <= 60 &&
          item.start_ts / 1000 >= previous.timestamp!) {
        previous.excerpt += " " + excerpt;
      } else {
        if (passages.length >= MAX_PASSAGES_PER_SOURCE) return passages;
        passages.push({ kind: "transcript", excerpt, timestamp: item.start_ts / 1000 });
      }
    }
  }
  return passages;
}
