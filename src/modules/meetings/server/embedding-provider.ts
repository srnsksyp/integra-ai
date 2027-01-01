import OpenAI from "openai";
import { EMBEDDING_DIMENSION, normalizeVector } from "./semantic-ranking";

export interface EmbeddingProvider {
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
}

export function validateEmbeddings(vectors: number[][], expected: number): number[][] {
  if (vectors.length !== expected) throw new Error("Invalid embedding response");
  return vectors.map(vector => {
    const normalized = normalizeVector(vector);
    if (normalized.length !== EMBEDDING_DIMENSION) throw new Error("Invalid embedding response");
    return normalized;
  });
}

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly model = "text-embedding-3-small";
  async embed(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const client = new OpenAI({ timeout: 20000, maxRetries: 0 });
    const response = await client.embeddings.create({
      model: this.model, input: texts, dimensions: EMBEDDING_DIMENSION,
    });
    const rows = [...response.data].sort((a, b) => a.index - b.index);
    if (rows.some((row, index) => row.index !== index)) throw new Error("Invalid embedding response");
    return validateEmbeddings(rows.map(row => row.embedding), texts.length);
  }
}
