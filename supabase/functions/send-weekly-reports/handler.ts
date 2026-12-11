import { prepareWeeklyReports } from "../_shared/insights.ts";
import { json, requireCronSecret, type Handler } from "../_shared/runtime.ts";

export const handler: Handler = async (req, deps) => {
  requireCronSecret(req, deps);
  const result = await prepareWeeklyReports(deps.store, deps.llm, new Date());
  return json({ success: true, ...result });
};
