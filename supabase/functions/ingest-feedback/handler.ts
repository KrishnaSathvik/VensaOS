// Server-to-server ingestion: POST a report with the `x-vensa-key` header.
// Same validation, idempotency (submissionKey) and processing as the public form.
import { z } from "../_shared/deps.ts";
import { enforceRateLimit, RATE_LIMITS } from "../_shared/abuse.ts";
import { authenticateApiKey, touchApiKey } from "../_shared/api-keys.ts";
import { acceptReport } from "../_shared/intake.ts";
import { fail, HttpError, parseJson, type Handler } from "../_shared/runtime.ts";

const schema = z.object({
  submissionKey: z.string().uuid(),
  type: z.enum(["bug", "feature", "general"]),
  description: z.string().trim().min(1).max(5000),
  expectedBehavior: z.string().max(5000).optional(),
  reproductionSteps: z.string().max(5000).optional(),
  pageUrl: z.string().max(2000).optional(),
  reporterEmail: z.string().email().max(320).optional(),
  emailUpdatesEnabled: z.boolean().optional(),
  browserName: z.string().max(120).optional(),
  browserVersion: z.string().max(120).optional(),
  operatingSystem: z.string().max(120).optional(),
  deviceType: z.string().max(80).optional(),
}).strict();

export const handler: Handler = async (req, deps) => {
  const key = req.headers.get("x-vensa-key")?.trim() ?? "";
  if (!key) throw new HttpError(401, "A valid x-vensa-key header is required");
  const { store } = deps;
  const apiKey = await authenticateApiKey(store, key);
  await enforceRateLimit(store, RATE_LIMITS.ingestPerKey, apiKey.id);
  const input = await parseJson(req, schema, "Invalid report payload");

  const project = await store.get("projects", apiKey.project_id);
  if (!project || project.is_active === false) return fail("Project not found or not accepting reports", 404);
  if (!(project.feedback_types_enabled ?? []).includes(input.type)) return fail("This feedback type is not enabled", 400);
  await touchApiKey(store, apiKey.id);
  return await acceptReport(deps, project, { ...input, attachmentIds: [] }, "api");
};
