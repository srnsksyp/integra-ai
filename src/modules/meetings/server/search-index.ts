import { redactPiiText } from "@/lib/pii-redaction";
import { type EmbeddingProvider, validateEmbeddings } from "./embedding-provider";
import { chunkSummary, chunkTranscript, type SearchPassage } from "./semantic-ranking";

export type IndexSource = { id: string; sourceHash: string; summary: string | null; transcriptUrl: string | null };
export type IndexedPassage = SearchPassage & { embedding: number[] };
export type IndexDependencies = {
  load(id: string): Promise<IndexSource | null>;
  isIndexed(source: IndexSource, model: string): Promise<boolean>;
  transcript(url: string): Promise<Parameters<typeof chunkTranscript>[0]>;
  replace(source: IndexSource, model: string, passages: IndexedPassage[]): Promise<boolean>;
};

export async function indexMeeting(id: string, provider: EmbeddingProvider, deps: IndexDependencies) {
  const source = await deps.load(id);
  if (!source || await deps.isIndexed(source, provider.model)) return false;
  const passages: SearchPassage[] = chunkSummary(redactPiiText(source.summary ?? ""))
    .map(excerpt => ({ kind: "summary", excerpt, timestamp: null }));
  if (source.transcriptUrl) {
    const items = await deps.transcript(source.transcriptUrl);
    passages.push(...chunkTranscript(items.map(item => ({
      ...item, text: typeof item.text === "string" ? redactPiiText(item.text) : undefined,
    }))));
  }
  const indexed: IndexedPassage[] = [];
  for (let i = 0; i < passages.length; i += 24) {
    const batch = passages.slice(i, i + 24);
    const vectors = validateEmbeddings(await provider.embed(batch.map(p => p.excerpt)), batch.length);
    indexed.push(...batch.map((passage, index) => ({ ...passage, embedding: vectors[index] })));
  }
  // No writes occur until every provider batch succeeds; the store rechecks the source.
  return deps.replace(source, provider.model, indexed);
}
