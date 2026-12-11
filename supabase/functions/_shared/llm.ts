// Provider-independent LLM access. Feature code depends only on `LlmAdapter`;
// the Claude implementation lives here and is the only place that knows the SDK.
//
// Paid model calls are OFF by default: `llmFromEnv()` returns null unless
// AI_PROVIDER_ENABLED is exactly "true" and an API key is configured. With no adapter,
// every AI feature uses its deterministic fallback.

import { Anthropic } from "./deps.ts";

export interface LlmImage {
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  /** Base64 data without a data: prefix. */
  data: string;
}

export interface LlmRequest {
  prompt: string;
  response_json_schema: Record<string, unknown>;
  /** Routing hint used for model choice, budgets and cost records. */
  task?: string;
  images?: LlmImage[];
  maxOutputTokens?: number;
  /** Set by the intelligence engine's router; adapters fall back to their default. */
  model?: string;
  effort?: LlmEffort;
  /** Project the call is made for; used for per-project budgets and the cost ledger. */
  projectId?: string | null;
  /** Receives this call's token usage (also reported for refusals, which are billed). */
  onUsage?: (usage: LlmUsage) => void | Promise<void>;
}

export type LlmEffort = "low" | "medium" | "high";

export interface LlmUsage {
  provider: string;
  model: string;
  task: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface LlmAdapter {
  invoke(input: LlmRequest): Promise<unknown>;
}

export const DEFAULT_MODEL = "claude-haiku-5-5";

/** USD per million tokens (prompts up to 100K tokens). Unknown models are priced conservatively. */
const PRICING: Record<string, { input: number; output: number }> = {
  "claude-haiku-5-5": { input: 0.10, output: 0.50 },
  "claude-sonnet-5-5": { input: 2.00, output: 10.00 },
};

export function isKnownModel(model: string): boolean {
  return Object.hasOwn(PRICING, model);
}

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const price = PRICING[model] ?? { input: 10, output: 50 };
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}

export class LlmRefusalError extends Error {}

/** Structured-output Claude adapter. Low effort keeps classification fast and cheap. */
export function createClaudeAdapter(options: {
  apiKey: string;
  model?: string;
  onUsage?: (usage: LlmUsage) => void | Promise<void>;
  client?: Pick<InstanceType<typeof Anthropic>, "messages">;
}): LlmAdapter {
  const client = options.client ?? new Anthropic({ apiKey: options.apiKey, maxRetries: 1, timeout: 20_000 });
  const defaultModel = options.model ?? DEFAULT_MODEL;
  return {
    async invoke(input) {
      const model = input.model ?? defaultModel;
      const content: any[] = (input.images ?? []).map((image) => ({
        type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data },
      }));
      content.push({ type: "text", text: input.prompt });
      const response: any = await client.messages.create({
        model,
        max_tokens: input.maxOutputTokens ?? 4000,
        messages: [{ role: "user", content }],
        output_config: {
          effort: input.effort ?? "low",
          format: { type: "json_schema", schema: strictSchema(input.response_json_schema) },
        },
      } as any);
      const usage = response.usage ?? {};
      const record: LlmUsage = {
        provider: "anthropic", model, task: input.task ?? "unspecified",
        inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0,
        costUsd: estimateCostUsd(model, usage.input_tokens ?? 0, usage.output_tokens ?? 0),
      };
      await options.onUsage?.(record);
      await input.onUsage?.(record);
      if (response.stop_reason === "refusal") throw new LlmRefusalError("The model declined this request");
      if (response.stop_reason === "max_tokens") throw new Error("The model response was truncated");
      const text = (response.content ?? []).find((block: any) => block.type === "text")?.text;
      if (typeof text !== "string") throw new Error("The model returned no structured output");
      return JSON.parse(text);
    },
  };
}

/** Structured outputs require closed objects; add additionalProperties: false recursively. */
export function strictSchema(schema: unknown): Record<string, unknown> {
  if (Array.isArray(schema)) return schema.map(strictSchema) as unknown as Record<string, unknown>;
  if (!schema || typeof schema !== "object") return schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    out[key] = key === "properties"
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, strictSchema(v)]))
      : typeof value === "object" ? strictSchema(value) : value;
  }
  if (out.type === "object" && !("additionalProperties" in out)) out.additionalProperties = false;
  return out;
}

/** Returns a live adapter only when paid usage is explicitly enabled; otherwise null (deterministic fallback). */
export function llmFromEnv(onUsage?: (usage: LlmUsage) => void | Promise<void>): LlmAdapter | null {
  if (Deno.env.get("AI_PROVIDER_ENABLED") !== "true") return null;
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) return null;
  const model = Deno.env.get("AI_MODEL") ?? DEFAULT_MODEL;
  return createClaudeAdapter({ apiKey, model: isKnownModel(model) ? model : DEFAULT_MODEL, onUsage });
}
