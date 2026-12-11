// Phase 5: hybrid retrieval (full-text + embeddings) and project-specific learning.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { dbTest, createProject, createUser } from "./db.ts";
import { call, testDeps } from "./deps.ts";
import { hashingEmbedder } from "../_shared/embeddings.ts";
import { rankCandidates, reciprocalRankFusion, searchScores, storeIssueEmbedding } from "../_shared/hybrid-retrieval.ts";
import {
  applyLearnedSuggestThreshold, applyLearningToFallback, EMPTY_LEARNING, loadProjectLearning, suggestThresholdFor,
} from "../_shared/project-learning.ts";
import { buildClassificationPrompt } from "../_shared/feedback-processing.ts";
import { classifyFeedbackDeterministically } from "../_shared/feedback-fallback.ts";
import { handler as submitFeedback } from "../submit-feedback/handler.ts";
import { handler as reviewGrouping } from "../review-grouping/handler.ts";

const embedder = hashingEmbedder();

async function issue(store: any, project: any, title: string, description: string) {
  return await store.insert("issues", {
    project_id: project.id, title, description, public_code: `FI-${crypto.randomUUID().slice(0, 6).toUpperCase()}`, status: "open",
  });
}

Deno.test("reciprocal rank fusion rewards agreement across rankings", () => {
  const fused = reciprocalRankFusion([["a", "b"], ["b", "a"], ["b"]]);
  assert(fused.get("b")! > fused.get("a")!);
  const order = rankCandidates([{ id: "x", score: 1 }, { id: "y", score: 0 }], new Map([
    ["y", { issueId: "y", textRank: 0.4, semanticSimilarity: 0.9 }],
    ["x", { issueId: "x", textRank: 0, semanticSimilarity: 0.1 }],
  ]));
  assertEquals(order[0], "y");
});

dbTest("issue search rows follow issue text and stale embeddings are cleared", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const row = await issue(store, project, "CSV export broken", "Export button does nothing");
  const [search] = await store.sql`select * from public.issue_search where issue_id = ${row.id}`;
  assert(search, "trigger created the search row");
  await storeIssueEmbedding(store, row.id, await embedder.embed("CSV export broken"), embedder.model);
  await store.update("issues", row.id, { severity: "high" });
  const [kept] = await store.sql`select embedding is not null as has from public.issue_search where issue_id = ${row.id}`;
  assertEquals(kept.has, true, "unrelated column changes keep the embedding");
  await store.update("issues", row.id, { title: "PDF export broken" });
  const [cleared] = await store.sql`select embedding is not null as has from public.issue_search where issue_id = ${row.id}`;
  assertEquals(cleared.has, false, "text changes invalidate the embedding");
});

dbTest("hybrid scores rank the matching issue first by text and by meaning", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const exportIssue = await issue(store, project, "CSV export button does nothing", "Clicking export on reports never downloads a file");
  const loginIssue = await issue(store, project, "Login page slow", "Sign in takes a long time");
  for (const row of [exportIssue, loginIssue]) {
    await storeIssueEmbedding(store, row.id, await embedder.embed(`${row.title} ${row.description}`), embedder.model);
  }
  const query = "export on the reports page does not download anything";
  const scores = await searchScores(store, project.id, [exportIssue.id, loginIssue.id], query, await embedder.embed(query));
  assert(scores.get(exportIssue.id)!.textRank > scores.get(loginIssue.id)!.textRank);
  assert(scores.get(exportIssue.id)!.semanticSimilarity! > scores.get(loginIssue.id)!.semanticSimilarity!);
  const other = await createProject(store, owner.id);
  const foreign = await searchScores(store, other.id, [exportIssue.id], query, null);
  assertEquals(foreign.size, 0, "scores never cross projects");
});

dbTest("new issues created from reports get an embedding", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id, { slug: "embed" });
  const submitted = await call(submitFeedback, testDeps(store), {
    projectSlug: "embed", submissionKey: crypto.randomUUID(), type: "bug",
    description: "The CSV export button does nothing when I click it on the reports page.",
  });
  assertEquals(submitted.status, 200);
  const [row] = await store.sql`select s.embedding_model from public.issue_search s join public.issues i on i.id = s.issue_id
    where i.project_id = ${project.id}`;
  assertEquals(row.embedding_model, "test-hashing");
});

Deno.test("suggestion threshold adapts only after enough reviews and never touches auto-grouping", () => {
  assertEquals(suggestThresholdFor(1, 8), 0.65);
  assertEquals(suggestThresholdFor(2, 10), 0.8);
  assertEquals(suggestThresholdFor(5, 5), 0.72);
  const strict = { ...EMPTY_LEARNING, suggestThreshold: 0.8 };
  assertEquals(applyLearnedSuggestThreshold("suggest", 0.7, strict), "separate");
  assertEquals(applyLearnedSuggestThreshold("suggest", 0.82, strict), "suggest");
  assertEquals(applyLearnedSuggestThreshold("auto_group", 0.86, strict), "auto_group");
});

dbTest("owner corrections become project conventions for prompts and the fallback", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id, { slug: "learn" });
  const deps = testDeps(store);
  const description = "Invoices PDF download shows the wrong currency symbol for euro customers.";
  const submitted = await call(submitFeedback, deps, { projectSlug: "learn", submissionKey: crypto.randomUUID(), type: "bug", description });
  assertEquals(submitted.status, 200);
  const [created] = await store.find("issues", { project_id: project.id });
  const corrected = await call(reviewGrouping, deps, {
    action: "correct_classification", issueId: created.id, category: "data", severity: "high", productArea: "Billing",
  }, { user: owner.id });
  assertEquals(corrected.status, 200, JSON.stringify(corrected.body));

  const learning = await loadProjectLearning(store, project.id);
  assertEquals(learning.examples.length, 1);
  assert(learning.productAreas.includes("Billing"));
  const prompt = buildClassificationPrompt({ type: "bug", description: "x" }, learning);
  assert(prompt.includes("<project_conventions>") && prompt.includes("Billing"));

  const similar = "Invoices PDF download shows wrong currency symbol for euro accounts.";
  const adjusted = applyLearningToFallback(classifyFeedbackDeterministically({ type: "bug", description: similar }), similar, learning);
  assertEquals([adjusted.category, adjusted.severity, adjusted.productArea], ["data", "high", "Billing"]);
  const unrelated = "Dark mode would be nice.";
  const untouched = applyLearningToFallback(classifyFeedbackDeterministically({ type: "feature", description: unrelated }), unrelated, learning);
  assert(untouched.productArea !== "Billing");
});
