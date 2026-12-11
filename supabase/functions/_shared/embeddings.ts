// Text embeddings for semantic duplicate retrieval. Production uses Supabase's built-in
// gte-small model inside the Edge Runtime (no external API, no per-call charge).
// Anywhere it is unavailable, retrieval falls back to full-text search only.

export const EMBEDDING_DIMENSIONS = 384;
export const GTE_SMALL = "gte-small";

export interface Embedder {
  model: string;
  embed(text: string): Promise<number[]>;
}

interface SupabaseAiSession {
  run(input: string, options: { mean_pool: boolean; normalize: boolean }): Promise<unknown>;
}

declare const Supabase: { ai: { Session: new (model: string) => SupabaseAiSession } } | undefined;

let session: SupabaseAiSession | null = null;

/** gte-small via `Supabase.ai.Session`, or null outside the Supabase Edge Runtime. */
export function supabaseEmbedder(): Embedder | null {
  if (typeof Supabase === "undefined" || !Supabase?.ai?.Session) return null;
  return {
    model: GTE_SMALL,
    async embed(text) {
      session ??= new Supabase!.ai.Session(GTE_SMALL);
      const output = await session.run(embeddingInput(text), { mean_pool: true, normalize: true });
      const vector = Array.from(output as ArrayLike<number>);
      if (vector.length !== EMBEDDING_DIMENSIONS || vector.some((n) => !Number.isFinite(n))) {
        throw new Error("Unexpected embedding output");
      }
      return vector;
    },
  };
}

/** gte-small reads at most 512 tokens; trimming keeps CPU time predictable. */
export function embeddingInput(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 2000);
}

/** pgvector text literal. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.map((n) => Number(n.toFixed(6))).join(",")}]`;
}

export async function embedSafely(embedder: Embedder | null | undefined, text: string, timeoutMs = 4000): Promise<number[] | null> {
  if (!embedder || !text.trim()) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      embedder.embed(text),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Deterministic stand-in used by tests and local runs: hashed bag of word stems,
 * L2-normalised. Similar wording gives similar vectors, which is all retrieval tests need.
 */
export function hashingEmbedder(): Embedder {
  return {
    model: "test-hashing",
    embed(text) {
      const vector = new Array(EMBEDDING_DIMENSIONS).fill(0);
      for (const word of text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []) {
        const stem = word.slice(0, 6);
        let hash = 2166136261;
        for (const char of stem) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
        vector[Math.abs(hash) % EMBEDDING_DIMENSIONS] += 1;
      }
      const norm = Math.hypot(...vector) || 1;
      return Promise.resolve(vector.map((n) => n / norm));
    },
  };
}
