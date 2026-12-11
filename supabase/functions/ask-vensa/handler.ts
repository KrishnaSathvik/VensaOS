import { z } from "../_shared/deps.ts";
import { enforceRateLimit, RATE_LIMITS } from "../_shared/abuse.ts";
import { askVensa } from "../_shared/insights.ts";
import { json, parseJson, requireProjectAccess, requireUser, type Handler } from "../_shared/runtime.ts";

const schema = z.object({
  projectId: z.string().uuid(),
  question: z.string().trim().min(3).max(500),
});

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const input = await parseJson(req, schema, "Ask a question between 3 and 500 characters");
  await requireProjectAccess(deps.store, owner, input.projectId);
  await enforceRateLimit(deps.store, RATE_LIMITS.askPerOwner, owner);
  const result = await askVensa(deps.store, input.projectId, input.question, { llm: deps.llm, embedder: deps.embedder });
  return json({ success: true, ...result });
};
