import OpenAI from "openai";
export interface EmbeddingProvider {
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
}
export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly model = "text-embedding-3-small";
  async embed(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const client = new OpenAI({ timeout: 20000, maxRetries: 0 });
    const response = await client.embeddings.create({ model: this.model, input: texts });
    const vectors = [...response.data].sort((a,b) => a.index-b.index).map(row => row.embedding);
    if (vectors.length !== texts.length || vectors.some(v => v.length !== 1536 || v.some(n => !Number.isFinite(n)))) {
      throw new Error("Invalid embedding response");
    }
    return vectors;
  }
}
