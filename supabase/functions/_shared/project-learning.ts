// Project-specific learning from owner decisions already stored in the database:
//   - Owner-corrected reports become labelled examples (AI prompt context and a
//     nearest-neighbour adjustment for the deterministic fallback).
//   - Known product areas keep new labels consistent with the project's vocabulary.
//   - Accepted/rejected duplicate suggestions tune how eagerly new suggestions are made.
// Nothing here can lower the automatic-grouping threshold.

import type { Store, Row } from "./db.ts";
import { OWNER_CORRECTED_MODE } from "./feedback-fallback.ts";
import { termOverlap, type DuplicateOutcome, type ReportAnalysis } from "./feedback-intelligence.ts";

export interface CorrectionExample {
  description: string;
  feedbackType: string;
  category: ReportAnalysis["category"];
  severity: ReportAnalysis["severity"];
  productArea: string | null;
}

export interface ProjectLearning {
  examples: CorrectionExample[];
  productAreas: string[];
  /** Minimum confidence for a "suggest" outcome; the default rule uses 0.65. */
  suggestThreshold: number;
  reviewedSuggestions: number;
}

export const EMPTY_LEARNING: ProjectLearning = { examples: [], productAreas: [], suggestThreshold: 0.65, reviewedSuggestions: 0 };

const MIN_REVIEWS_TO_ADAPT = 10;

export function suggestThresholdFor(accepted: number, rejected: number): number {
  const reviewed = accepted + rejected;
  if (reviewed < MIN_REVIEWS_TO_ADAPT) return EMPTY_LEARNING.suggestThreshold;
  const rejectRate = rejected / reviewed;
  if (rejectRate >= 0.75) return 0.8;
  if (rejectRate >= 0.5) return 0.72;
  return EMPTY_LEARNING.suggestThreshold;
}

export async function loadProjectLearning(store: Store, projectId: string): Promise<ProjectLearning> {
  const examples = await store.sql`
    select description, type, ai_category, ai_severity, ai_product_area from public.feedback_submissions
    where project_id = ${projectId} and ai_analysis_mode = ${OWNER_CORRECTED_MODE}
      and ai_category is not null and ai_severity is not null
    order by updated_at desc limit 8` as Row[];
  const areas = await store.sql`
    select product_area from public.issues
    where project_id = ${projectId} and product_area is not null and status <> 'duplicate'
    group by product_area order by count(*) desc, product_area limit 15` as Row[];
  const [reviews] = await store.sql`
    select count(*) filter (where status = 'accepted')::int as accepted,
           count(*) filter (where status = 'rejected')::int as rejected
    from (select status from public.duplicate_suggestions
          where project_id = ${projectId} and status in ('accepted', 'rejected')
          order by reviewed_at desc nulls last limit 30) recent` as Row[];
  const accepted = reviews?.accepted ?? 0;
  const rejected = reviews?.rejected ?? 0;
  return {
    examples: examples.map((row) => ({
      description: String(row.description).slice(0, 300), feedbackType: row.type,
      category: row.ai_category, severity: row.ai_severity, productArea: row.ai_product_area ?? null,
    })),
    productAreas: areas.map((row) => row.product_area),
    suggestThreshold: suggestThresholdFor(accepted, rejected),
    reviewedSuggestions: accepted + rejected,
  };
}

/** Prompt section describing the project's conventions. Treated as untrusted data by the prompt. */
export function learningPromptSection(learning: ProjectLearning): string[] {
  if (!learning.examples.length && !learning.productAreas.length) return [];
  return [
    "",
    "The owner's past corrections show how this project labels feedback. Prefer an existing product area when one fits.",
    "<project_conventions>",
    JSON.stringify({
      productAreas: learning.productAreas,
      correctedExamples: learning.examples.map((example) => ({
        description: example.description, category: example.category, severity: example.severity, productArea: example.productArea,
      })),
    }),
    "</project_conventions>",
  ];
}

/**
 * Deterministic fallback adjustment: when a report closely matches an owner-corrected
 * example, adopt that example's category and severity. Product area snaps to an existing one.
 */
export function applyLearningToFallback(analysis: ReportAnalysis, description: string, learning: ProjectLearning): ReportAnalysis {
  let best: { example: CorrectionExample; score: number } | null = null;
  for (const example of learning.examples) {
    const score = termOverlap(description, example.description);
    if (score >= 0.5 && (!best || score > best.score)) best = { example, score };
  }
  if (!best) return analysis;
  return {
    ...analysis,
    category: best.example.category,
    severity: best.example.severity,
    productArea: best.example.productArea ?? analysis.productArea,
    severityReasons: [...analysis.severityReasons, "Matches a report the owner previously corrected."].slice(0, 8),
  };
}

/** Owners who reject most suggestions get fewer, more confident ones. Auto-grouping is unchanged. */
export function applyLearnedSuggestThreshold(outcome: DuplicateOutcome, confidence: number, learning: ProjectLearning): DuplicateOutcome {
  return outcome === "suggest" && confidence < learning.suggestThreshold ? "separate" : outcome;
}
