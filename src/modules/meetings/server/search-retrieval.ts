import { TRPCError } from "@trpc/server";
import { redactPiiText } from "@/lib/pii-redaction";
import { type EmbeddingProvider, validateEmbeddings } from "./embedding-provider";

export async function retrieveSemanticResults<T>(
  ownerId: string, query: string, limit: number, provider: EmbeddingProvider,
  deps: {
    hasPassages(ownerId: string, model: string): Promise<boolean>;
    rank(ownerId: string, model: string, vector: number[], limit: number): Promise<T[]>;
  }
): Promise<T[]> {
  if (!await deps.hasPassages(ownerId, provider.model)) return [];
  let vector: number[];
  try {
    [vector] = validateEmbeddings(await provider.embed([redactPiiText(query)]), 1);
  } catch {
    throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Semantic search is temporarily unavailable. Please retry." });
  }
  // The rank query independently rechecks access after the external request.
  return deps.rank(ownerId, provider.model, vector, limit);
}
