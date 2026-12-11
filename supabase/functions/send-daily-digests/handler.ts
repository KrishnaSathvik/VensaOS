import { prepareDueDigests } from "../_shared/free-maintenance.ts";
import { json, requireCronSecret, type Handler } from "../_shared/runtime.ts";

export const handler: Handler = async (req, deps) => {
  requireCronSecret(req, deps);
  const result = await prepareDueDigests(deps.store, new Date());
  return json({
    success: true, projectsChecked: result.projectsChecked, queued: result.queued,
    skippedEmpty: result.skippedEmpty, duplicate: result.duplicate,
  });
};
