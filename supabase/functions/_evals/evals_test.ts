import { assert, assertEquals } from "jsr:@std/assert@1";
import type { LlmAdapter, LlmRequest } from "../_shared/llm.ts";
import { CLASSIFICATION_CASES } from "./classification-cases.ts";
import { accuracy, evaluateClassification } from "./run.ts";

/** Mocked model that answers each case with its labeled expectation. */
function oracle(): LlmAdapter {
  return {
    invoke: (input: LlmRequest) => {
      const item = CLASSIFICATION_CASES.find((c) => input.prompt.includes(c.submission.description))!;
      return Promise.resolve({
        summary: item.submission.description.slice(0, 120), feedbackType: item.submission.type,
        category: item.expect.category[0], productArea: "App", severity: item.expect.severity[0],
        severityReasons: [], keywords: [], reproducibility: "unknown",
        coreWorkflowBlocked: item.expect.coreWorkflowBlocked, confidence: 0.9,
      });
    },
  };
}

Deno.test("eval: deterministic baseline stays above its floor", async () => {
  const score = accuracy(await evaluateClassification(null, CLASSIFICATION_CASES));
  // Floors guard against regressions in the fallback heuristics.
  assert(score.category >= 0.5, `category ${score.category}`);
  assert(score.severity >= 0.5, `severity ${score.severity}`);
  assert(score.coreWorkflowBlocked >= 0.5, `blocked ${score.coreWorkflowBlocked}`);
});

Deno.test("eval: a correct (mocked) model scores perfectly with no fallbacks", async () => {
  const report = await evaluateClassification(oracle(), CLASSIFICATION_CASES);
  assertEquals(report.failures, []);
  assertEquals(report.fallbacks, 0);
});

Deno.test("eval: invalid model output is counted as a fallback, never trusted", async () => {
  const broken: LlmAdapter = { invoke: () => Promise.resolve({ category: "made_up" }) };
  const report = await evaluateClassification(broken, CLASSIFICATION_CASES);
  assertEquals(report.fallbacks, CLASSIFICATION_CASES.length);
});
