import { z } from "../_shared/deps.ts";
import { ownerCanRetryNotification } from "../_shared/notifications.ts";
import { fail, json, parseJson, requireUser, type Handler } from "../_shared/runtime.ts";

const schema = z.object({ deliveryId: z.string().uuid() });

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const { deliveryId } = await parseJson(req, schema, "Invalid retry request");
  const delivery = await deps.store.get("notification_deliveries", deliveryId);
  const project = delivery ? await deps.store.get("projects", delivery.project_id) : null;
  if (!delivery || !project || project.owner_id !== owner) return fail("Delivery not found", 404);
  if (!ownerCanRetryNotification(owner, project, delivery)) return fail("Only failed or dead-letter deliveries can be retried", 409);
  const updated = await deps.store.transaction(async (tx) => {
    const [row] = await tx.updateWhere("notification_deliveries", { id: delivery.id, status: ["failed", "dead_letter"] }, {
      status: "pending", next_attempt_at: new Date().toISOString(), last_error_code: undefined, last_error_message: undefined,
      sending_started_at: undefined, lease_expires_at: undefined,
    });
    if (!row) return null;
    await tx.insert("activity_events", {
      project_id: delivery.project_id, issue_id: delivery.issue_id, submission_id: delivery.submission_id,
      event_type: "notification_retried", actor_type: "owner", actor_id: owner,
      metadata: { deliveryId: delivery.id, preservedAttemptCount: delivery.attempt_count ?? 0 },
    });
    return row;
  });
  if (!updated) return fail("Only failed or dead-letter deliveries can be retried", 409);
  return json({ success: true, delivery: updated });
};
