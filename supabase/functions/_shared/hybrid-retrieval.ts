// Candidate retrieval for duplicate detection: reciprocal-rank fusion of the existing
// heuristic score, PostgreSQL full-text rank and (when available) gte-small cosine similarity.

import type { Row, Store } from "./db.ts";
import { toVectorLiteral } from "./embeddings.ts";

export interface SearchScore {
  issueId: string;
  textRank: number;
  semanticSimilarity: number | null;
}

export async function searchScores(store: Store, projectId: string, issueIds: string[], queryText: string, embedding: number[] | null): Promise<Map<string, SearchScore>> {
  if (!issueIds.length) return new Map();
  const rows = await store.sql`
    select * from public.issue_search_scores(
      ${projectId}, ${issueIds}::uuid[], ${queryText},
      ${embedding ? toVectorLiteral(embedding) : null}::extensions.vector
    )` as Row[];
  return new Map(rows.map((row) => [row.issue_id, {
    issueId: row.issue_id, textRank: Number(row.text_rank ?? 0),
    semanticSimilarity: row.semantic_similarity === null ? null : Number(row.semantic_similarity),
  }]));
}

const RRF_K = 60;

/** Fuses several rankings (each best-first). Items missing from a ranking get no credit from it. */
export function reciprocalRankFusion(rankings: string[][]): Map<string, number> {
  const fused = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((id, index) => fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + index + 1)));
  }
  return fused;
}

/** Orders candidates best-first using heuristic, text and semantic signals. */
export function rankCandidates(heuristic: Array<{ id: string; score: number }>, scores: Map<string, SearchScore>): string[] {
  const byHeuristic = [...heuristic].sort((a, b) => b.score - a.score).map((item) => item.id);
  const all = [...scores.values()];
  const byText = all.filter((s) => s.textRank > 0).sort((a, b) => b.textRank - a.textRank).map((s) => s.issueId);
  const bySemantic = all.filter((s) => s.semanticSimilarity !== null && s.semanticSimilarity > 0.3)
    .sort((a, b) => b.semanticSimilarity! - a.semanticSimilarity!).map((s) => s.issueId);
  const fused = reciprocalRankFusion([byHeuristic, byText, bySemantic]);
  return [...fused.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

export async function storeIssueEmbedding(store: Store, issueId: string, embedding: number[], model: string) {
  await store.sql`update public.issue_search set embedding = ${toVectorLiteral(embedding)}::extensions.vector,
    embedding_model = ${model}, updated_at = now() where issue_id = ${issueId}`;
}
