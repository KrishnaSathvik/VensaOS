import { z } from "../_shared/deps.ts";
import { enforceRateLimit, RATE_LIMITS } from "../_shared/abuse.ts";
import { loadTrackingContext } from "../_shared/reporter-workflow.ts";
import { buildTrackingProjection } from "../_shared/tracking-projection.ts";
import { json, parseJson, type Handler } from "../_shared/runtime.ts";

const schema = z.object({ token: z.string().min(1).max(200) });

export const handler: Handler = async (req, deps) => {
  const { store } = deps;
  const client = await deps.clientKey?.(req) ?? null;
  await enforceRateLimit(store, RATE_LIMITS.trackingPerClient, client);
  const { token } = await parseJson(req, schema);
  const { grant, submission, issue } = await loadTrackingContext(store, token);
  await store.update("reporter_access", grant.id, { last_accessed_at: new Date().toISOString() }).catch(() => undefined);
  await store.sql`update public.reporter_messages set is_read_by_reporter = true
    where submission_id = ${submission.id} and visibility = 'public' and sender_type <> 'reporter' and not is_read_by_reporter`;
  return json(await buildTrackingProjection(store, submission, issue));
};
