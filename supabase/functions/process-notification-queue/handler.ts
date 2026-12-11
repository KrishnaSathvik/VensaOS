import { processNotificationBatch } from "../_shared/free-maintenance.ts";
import { dispatchGate, json, requireCronSecret, type Handler } from "../_shared/runtime.ts";

export const handler: Handler = async (req, deps) => {
  requireCronSecret(req, deps);
  const counts = await processNotificationBatch(deps.store, { ...dispatchGate(deps), now: new Date() });
  return json({ success: true, ...counts });
};
