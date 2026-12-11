import { z } from "../_shared/deps.ts";
import { runFreeMaintenance, sanitizeMaintenanceSummary } from "../_shared/free-maintenance.ts";
import { fail, json, requireUser, type Handler } from "../_shared/runtime.ts";

const schema = z.object({ projectId: z.string().uuid().optional(), bypassThrottle: z.boolean().optional() }).optional();

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const parsed = schema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return fail("Invalid maintenance request", 400);
  const summary = await runFreeMaintenance({
    store: deps.store, ownerId: owner, projectId: parsed.data?.projectId,
    bypassThrottle: parsed.data?.bypassThrottle === true, emailAdapter: deps.email,
    appBaseUrl: deps.config.appBaseUrl, notificationIntegrationEnabled: deps.config.notificationIntegrationEnabled,
    requestUrl: deps.config.appBaseUrl,
  });
  if (summary.status === "unauthorized") return fail("You do not have access to run maintenance", 403);
  if (summary.status === "no_project") return fail("No owned project was found", 404);
  return json({ success: true, ...sanitizeMaintenanceSummary(summary) });
};
