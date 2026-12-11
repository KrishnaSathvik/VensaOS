// Eval runner. Tests use mocked adapters; a live run needs explicit opt-in (see cli.ts).
import { analyzeSubmission } from "../_shared/feedback-processing.ts";
import type { LlmAdapter } from "../_shared/llm.ts";
import type { ClassificationCase } from "./classification-cases.ts";

export interface EvalReport {
  total: number;
  category: number;
  severity: number;
  coreWorkflowBlocked: number;
  /** Cases where the AI path failed validation or errored and the deterministic fallback answered. */
  fallbacks: number;
  failures: Array<{ id: string; field: string; got: unknown }>;
}

export async function evaluateClassification(llm: LlmAdapter | null, cases: ClassificationCase[]): Promise<EvalReport> {
  const report: EvalReport = { total: cases.length, category: 0, severity: 0, coreWorkflowBlocked: 0, fallbacks: 0, failures: [] };
  for (const item of cases) {
    const { analysis, mode } = await analyzeSubmission({ id: item.id, project_id: null, ...item.submission }, llm, { analysisTimeoutMs: 30_000 });
    if (llm && mode !== "ai") report.fallbacks += 1;
    if (item.expect.category.includes(analysis.category)) report.category += 1;
    else report.failures.push({ id: item.id, field: "category", got: analysis.category });
    if (item.expect.severity.includes(analysis.severity)) report.severity += 1;
    else report.failures.push({ id: item.id, field: "severity", got: analysis.severity });
    if (item.expect.coreWorkflowBlocked === analysis.coreWorkflowBlocked) report.coreWorkflowBlocked += 1;
    else report.failures.push({ id: item.id, field: "coreWorkflowBlocked", got: analysis.coreWorkflowBlocked });
  }
  return report;
}

export function accuracy(report: EvalReport) {
  const pct = (n: number) => report.total ? n / report.total : 0;
  return { category: pct(report.category), severity: pct(report.severity), coreWorkflowBlocked: pct(report.coreWorkflowBlocked) };
}
