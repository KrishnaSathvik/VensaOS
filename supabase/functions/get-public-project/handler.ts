import { z } from "../_shared/deps.ts";
import { enforceRateLimit, RATE_LIMITS } from "../_shared/abuse.ts";
import { fail, json, parseJson, type Handler } from "../_shared/runtime.ts";

// Anonymous visitors cannot read projects directly (RLS is owner-only); this returns
// only the safe branding fields the public portal needs. It never lists or creates projects.
const schema = z.object({ slug: z.string().min(1).max(64) });

export const handler: Handler = async (req, deps) => {
  const { store } = deps;
  const client = await deps.clientKey?.(req) ?? null;
  await enforceRateLimit(store, RATE_LIMITS.publicProjectPerClient, client);
  const { slug } = await parseJson(req, schema);
  const project = await store.first("projects", { slug });
  if (!project || project.is_active === false) return fail("Project not found or not accepting reports", 404);
  return json({
    slug: project.slug,
    name: project.name,
    description: project.description ?? null,
    productUrl: project.product_url ?? null,
    allowAnonymous: project.allow_anonymous !== false,
    feedbackTypesEnabled: project.feedback_types_enabled ?? ["bug", "feature", "general"],
    collectReporterEmail: project.collect_reporter_email !== false,
    isActive: project.is_active !== false,
  });
};
