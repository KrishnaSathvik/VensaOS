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
  const { submission, issue } = await loadTrackingContext(store, token);
  const updated = await store.transaction(async (tx) => {
    const [changed] = await tx.updateWhere("feedback_submissions", { id: submission.id, reporter_email_updates_enabled: true }, { reporter_email_updates_enabled: false });
    if (changed) {
      await tx.insert("activity_events", {
        project_id: submission.project_id, issue_id: issue.id, submission_id: submission.id,
        event_type: "email_consent_disabled", actor_type: "reporter", actor_id: "reporter",
        public_message: "Email updates were disabled for this report.",
      });
    }
    return changed ?? submission;
  });
  return json({ success: true, tracking: await buildTrackingProjection(store, updated, issue) });
};
