// Vensa Intelligence Engine: the only path from feature code to a paid model.
// It wraps a provider adapter with three controls:
//   1. Routing: each task has a model, effort and output cap (overridable per task, known models only).
//   2. Budgets: global daily/monthly and per-project daily USD caps, checked before every call.
//   3. Ledger: every attempt (including budget blocks and refusals) is written to `ai_runs`.
// When a call is blocked or fails, the caller's deterministic fallback runs instead.

import type { Store } from "./db.ts";
import { DEFAULT_MODEL, isKnownModel, LlmRefusalError, type LlmAdapter, type LlmEffort, type LlmRequest, type LlmUsage } from "./llm.ts";

export type AiTask =
  | "classification"
  | "duplicate_decision"
  | "screenshot_analysis"
  | "clarification"
  | "engineering_brief"
  | "ask"
  | "insights"
  | "weekly_report";

export interface TaskRoute {
  model: string;
  effort: LlmEffort;
  maxOutputTokens: number;
}

/** Everything starts on the cheapest capable model; heavier tasks get more effort, not a pricier model. */
export const TASK_ROUTES: Record<AiTask, TaskRoute> = {
  classification: { model: DEFAULT_MODEL, effort: "low", maxOutputTokens: 2000 },
  duplicate_decision: { model: DEFAULT_MODEL, effort: "low", maxOutputTokens: 1500 },
  screenshot_analysis: { model: DEFAULT_MODEL, effort: "low", maxOutputTokens: 1500 },
  clarification: { model: DEFAULT_MODEL, effort: "low", maxOutputTokens: 800 },
  engineering_brief: { model: DEFAULT_MODEL, effort: "medium", maxOutputTokens: 3000 },
  ask: { model: DEFAULT_MODEL, effort: "medium", maxOutputTokens: 2000 },
  insights: { model: DEFAULT_MODEL, effort: "medium", maxOutputTokens: 3000 },
  weekly_report: { model: DEFAULT_MODEL, effort: "medium", maxOutputTokens: 3000 },
};

export interface AiBudget {
  dailyUsd: number;
  monthlyUsd: number;
  projectDailyUsd: number;
}

/** Conservative defaults: a few dollars a month at most even if AI is switched on. */
export const DEFAULT_BUDGET: AiBudget = { dailyUsd: 0.5, monthlyUsd: 5, projectDailyUsd: 0.2 };

export class BudgetExceededError extends Error {
  constructor(readonly scope: "daily" | "monthly" | "project_daily") {
    super(`AI ${scope.replace("_", " ")} budget reached`);
  }
}

export function isAiTask(task: unknown): task is AiTask {
  return typeof task === "string" && Object.hasOwn(TASK_ROUTES, task);
}

/** Per-task model overrides, e.g. `{"engineering_brief":"claude-sonnet-5-5"}`. Unknown tasks/models are ignored. */
export function parseRouteOverrides(raw: string | undefined | null): Partial<Record<AiTask, string>> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([task, model]) => isAiTask(task) && typeof model === "string" && isKnownModel(model)),
    ) as Partial<Record<AiTask, string>>;
  } catch {
    return {};
  }
}

export function routeFor(task: string | undefined, overrides: Partial<Record<AiTask, string>> = {}): TaskRoute {
  const base = isAiTask(task) ? TASK_ROUTES[task] : TASK_ROUTES.classification;
  const model = isAiTask(task) ? overrides[task] : undefined;
  return model ? { ...base, model } : base;
}

function positive(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function budgetFromEnv(env: (name: string) => string | undefined = (name) => Deno.env.get(name)): AiBudget {
  return {
    dailyUsd: positive(env("AI_DAILY_BUDGET_USD"), DEFAULT_BUDGET.dailyUsd),
    monthlyUsd: positive(env("AI_MONTHLY_BUDGET_USD"), DEFAULT_BUDGET.monthlyUsd),
    projectDailyUsd: positive(env("AI_PROJECT_DAILY_BUDGET_USD"), DEFAULT_BUDGET.projectDailyUsd),
  };
}

function startOfUtcDay(now: Date) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function startOfUtcMonth(now: Date) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

async function spendSince(store: Store, since: Date, projectId: string | null = null): Promise<number> {
  const [row] = await store.sql`select public.ai_spend_since(${since.toISOString()}, ${projectId}) as spent`;
  return Number(row?.spent ?? 0);
}

export async function checkBudget(store: Store, budget: AiBudget, projectId: string | null | undefined, now = new Date()) {
  if (await spendSince(store, startOfUtcMonth(now)) >= budget.monthlyUsd) throw new BudgetExceededError("monthly");
  if (await spendSince(store, startOfUtcDay(now)) >= budget.dailyUsd) throw new BudgetExceededError("daily");
  if (projectId && await spendSince(store, startOfUtcDay(now), projectId) >= budget.projectDailyUsd) {
    throw new BudgetExceededError("project_daily");
  }
}

export interface IntelligenceOptions {
  provider: LlmAdapter;
  providerName?: string;
  store: Store;
  budget?: AiBudget;
  overrides?: Partial<Record<AiTask, string>>;
  now?: () => Date;
}

/** Wraps a provider adapter with routing, budget enforcement and the cost ledger. */
export function createIntelligence(options: IntelligenceOptions): LlmAdapter {
  const budget = options.budget ?? DEFAULT_BUDGET;
  const providerName = options.providerName ?? "anthropic";
  return {
    async invoke(input: LlmRequest) {
      const task = isAiTask(input.task) ? input.task : "classification";
      const route = routeFor(task, options.overrides);
      const projectId = input.projectId ?? null;
      const ownerId = projectId
        ? (await options.store.sql`select owner_id from public.projects where id = ${projectId}`)[0]?.owner_id ?? null
        : null;
      const ledger = (values: Record<string, unknown>) => options.store.insert("ai_runs", {
        project_id: projectId, owner_id: ownerId, task, provider: providerName, model: route.model, ...values,
      }).catch(() => undefined); // The ledger must never break the feature path.

      try {
        await checkBudget(options.store, budget, projectId, options.now?.() ?? new Date());
      } catch (error) {
        if (error instanceof BudgetExceededError) await ledger({ outcome: "budget_blocked", error_code: error.scope });
        throw error;
      }

      let usage: LlmUsage | null = null;
      const started = Date.now();
      try {
        const output = await options.provider.invoke({
          ...input,
          task,
          model: route.model,
          effort: route.effort,
          maxOutputTokens: Math.min(input.maxOutputTokens ?? route.maxOutputTokens, route.maxOutputTokens),
          onUsage: async (reported) => {
            usage = reported;
            await input.onUsage?.(reported);
          },
        });
        await ledger(usageColumns(usage, started, "success"));
        return output;
      } catch (error) {
        const outcome = error instanceof LlmRefusalError ? "refused" : "error";
        await ledger({ ...usageColumns(usage, started, outcome), error_code: errorCode(error) });
        throw error;
      }
    },
  };
}

function usageColumns(usage: LlmUsage | null, started: number, outcome: string) {
  return {
    outcome,
    input_tokens: usage?.inputTokens ?? 0,
    output_tokens: usage?.outputTokens ?? 0,
    cost_usd: usage?.costUsd ?? 0,
    latency_ms: Math.max(0, Date.now() - started),
  };
}

function errorCode(error: unknown): string {
  if (error instanceof LlmRefusalError) return "refusal";
  const name = error instanceof Error ? error.name : "unknown";
  return name.slice(0, 80);
}
