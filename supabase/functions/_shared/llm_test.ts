import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { createClaudeAdapter, estimateCostUsd, llmFromEnv, strictSchema } from "./llm.ts";

function fakeClient(response: unknown, seen: unknown[] = []) {
  return { messages: { create: (body: unknown) => { seen.push(body); return Promise.resolve(response); } } } as any;
}

Deno.test("Claude adapter sends structured output at low effort and records usage without a network call", async () => {
  const seen: any[] = []; const usage: any[] = [];
  const adapter = createClaudeAdapter({
    apiKey: "test", client: fakeClient({ stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 100 }, content: [{ type: "text", text: "{\"ok\":true}" }] }, seen),
    onUsage: (u) => { usage.push(u); },
  });
  assertEquals(await adapter.invoke({ prompt: "hi", response_json_schema: { type: "object", properties: { ok: { type: "boolean" } } }, task: "classification" }), { ok: true });
  assertEquals(seen[0].model, "claude-haiku-5-5");
  assertEquals(seen[0].output_config.effort, "low");
  assertEquals(seen[0].output_config.format.schema.additionalProperties, false);
  assertEquals(usage[0].task, "classification");
  assertEquals(usage[0].costUsd, estimateCostUsd("claude-haiku-5-5", 1000, 100));
});

Deno.test("refusals and truncation throw so callers fall back", async () => {
  await assertRejects(() => createClaudeAdapter({ apiKey: "x", client: fakeClient({ stop_reason: "refusal", content: [] }) }).invoke({ prompt: "", response_json_schema: {} }));
  await assertRejects(() => createClaudeAdapter({ apiKey: "x", client: fakeClient({ stop_reason: "max_tokens", content: [] }) }).invoke({ prompt: "", response_json_schema: {} }));
});

Deno.test("paid usage stays off unless explicitly enabled", () => {
  Deno.env.delete("AI_PROVIDER_ENABLED");
  Deno.env.set("ANTHROPIC_API_KEY", "sk-test");
  assertEquals(llmFromEnv(), null);
  Deno.env.delete("ANTHROPIC_API_KEY");
});

Deno.test("strictSchema closes nested objects", () => {
  const schema = strictSchema({ type: "object", properties: { a: { type: "object", properties: {} }, b: { type: "array", items: { type: "object", properties: {} } } } });
  assertEquals((schema as any).properties.a.additionalProperties, false);
  assertEquals((schema as any).properties.b.items.additionalProperties, false);
});
