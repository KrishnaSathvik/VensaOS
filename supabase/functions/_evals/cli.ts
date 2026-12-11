// `npm run eval:ai` scores the deterministic baseline. A live model run costs money and
// only happens with AI_PROVIDER_ENABLED=true, ANTHROPIC_API_KEY set and AI_EVAL_LIVE=true.
import { llmFromEnv } from "../_shared/llm.ts";
import { CLASSIFICATION_CASES } from "./classification-cases.ts";
import { accuracy, evaluateClassification } from "./run.ts";

const live = Deno.env.get("AI_EVAL_LIVE") === "true" ? llmFromEnv() : null;
const report = await evaluateClassification(live, CLASSIFICATION_CASES);
console.log(JSON.stringify({ mode: live ? "live" : "deterministic", ...accuracy(report), fallbacks: report.fallbacks, failures: report.failures }, null, 2));
