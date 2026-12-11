// Intelligence engine: routing, budget caps and the cost ledger (real PostgreSQL, mocked provider).
import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { dbTest, createProject, createUser } from "./db.ts";
import { BudgetExceededError, budgetFromEnv, createIntelligence, parseRouteOverrides, routeFor } from "../_shared/intelligence.ts";
import { LlmRefusalError, type LlmAdapter, type LlmRequest } from "../_shared/llm.ts";

function mockProvider(seen: LlmRequest[], behavior: "ok" | "refuse" = "ok"): LlmAdapter {
  return {
    async invoke(input) {
      seen.push(input);
      await input.onUsage?.({ provider: "anthropic", model: input.model!, task: input.task!, inputTokens: 1000, outputTokens: 200, costUsd: 0.05 });
      if (behavior === "refuse") throw new LlmRefusalError("declined");
      return { ok: true };
    },
  };
}

Deno.test("routing uses the task table and only accepts known override models", () => {
  assertEquals(routeFor("engineering_brief").effort, "medium");
  assertEquals(routeFor("unknown-task").maxOutputTokens, routeFor("classification").maxOutputTokens);
  const overrides = parseRouteOverrides('{"engineering_brief":"claude-sonnet-5-5","ask":"gpt-x","nope":"claude-haiku-5-5"}');
  assertEquals(overrides, { engineering_brief: "claude-sonnet-5-5" });
  assertEquals(routeFor("engineering_brief", overrides).model, "claude-sonnet-5-5");
  assertEquals(parseRouteOverrides("not json"), {});
  assertEquals(budgetFromEnv(() => undefined).monthlyUsd, 5);
  assertEquals(budgetFromEnv((n) => (n === "AI_DAILY_BUDGET_USD" ? "-1" : "2")).dailyUsd, 0.5);
});

dbTest("engine routes, caps output, and records every call in ai_runs", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const seen: LlmRequest[] = [];
  const llm = createIntelligence({ provider: mockProvider(seen), store, budget: { dailyUsd: 1, monthlyUsd: 1, projectDailyUsd: 1 } });
  await llm.invoke({ prompt: "x", response_json_schema: {}, task: "classification", maxOutputTokens: 99_999, projectId: project.id });
  assertEquals(seen[0].model, "claude-haiku-5-5");
  assertEquals(seen[0].effort, "low");
  assertEquals(seen[0].maxOutputTokens, 2000);
  const [run] = await store.find("ai_runs", { project_id: project.id });
  assertEquals(run.outcome, "success");
  assertEquals(run.owner_id, owner.id);
  assertEquals(Number(run.cost_usd), 0.05);
  assertEquals(run.input_tokens, 1000);
});

dbTest("per-project daily budget blocks further calls and is logged", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const other = await createProject(store, owner.id);
  const seen: LlmRequest[] = [];
  const llm = createIntelligence({ provider: mockProvider(seen), store, budget: { dailyUsd: 10, monthlyUsd: 10, projectDailyUsd: 0.1 } });
  const call = (projectId: string) => llm.invoke({ prompt: "x", response_json_schema: {}, task: "classification", projectId });
  await call(project.id);
  await call(project.id);
  const error = await assertRejects(() => call(project.id), BudgetExceededError);
  assertEquals(error.scope, "project_daily");
  assertEquals(seen.length, 2, "the provider is not called once the cap is reached");
  await call(other.id); // other projects keep their own allowance
  const blocked = await store.find("ai_runs", { project_id: project.id, outcome: "budget_blocked" });
  assertEquals(blocked.length, 1);
});

dbTest("global daily budget and refusals are enforced and recorded", async (store) => {
  const seen: LlmRequest[] = [];
  const llm = createIntelligence({ provider: mockProvider(seen, "refuse"), store, budget: { dailyUsd: 0.05, monthlyUsd: 10, projectDailyUsd: 10 } });
  await assertRejects(() => llm.invoke({ prompt: "x", response_json_schema: {}, task: "ask" }), LlmRefusalError);
  const [refused] = await store.find("ai_runs", { outcome: "refused" });
  assertEquals(Number(refused.cost_usd), 0.05, "refusals are billed and counted");
  const error = await assertRejects(() => llm.invoke({ prompt: "x", response_json_schema: {}, task: "ask" }), BudgetExceededError);
  assertEquals(error.scope, "daily");
});
