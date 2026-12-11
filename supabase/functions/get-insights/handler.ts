import { z } from "../_shared/deps.ts";
import { computeInsights } from "../_shared/insights.ts";
import { json, parseJson, requireProjectAccess, requireUser, type Handler } from "../_shared/runtime.ts";

const schema = z.object({ projectId: z.string().uuid() });

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const { projectId } = await parseJson(req, schema, "Invalid insights request");
  await requireProjectAccess(deps.store, owner, projectId);
  return json({ success: true, insights: await computeInsights(deps.store, projectId) });
};
