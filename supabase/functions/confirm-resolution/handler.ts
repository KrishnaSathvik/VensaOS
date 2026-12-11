import { z } from "../_shared/deps.ts";
import { enforceRateLimit, RATE_LIMITS } from "../_shared/abuse.ts";
import { recalculateIssue } from "../_shared/issue-operations.ts";
import { bestEffortEnqueueAndDispatch } from "../_shared/notification-dispatch.ts";
import { notificationDedupeKey, safeExcerpt } from "../_shared/notifications.ts";
import { loadTrackingContext, resolutionConfirmationPatch } from "../_shared/reporter-workflow.ts";
import { buildTrackingProjection } from "../_shared/tracking-projection.ts";
import { dispatchGate, fail, HttpError, json, parseJson, type Handler } from "../_shared/runtime.ts";

const schema = z.object({
  token: z.string().min(1).max(200), idempotencyKey: z.string().uuid(),
  choice: z.enum(["fixed", "not_fixed"]), explanation: z.string().trim().max(5000).optional(),
});

export const handler: Handler = async (req, deps) => {
  const client = await deps.clientKey?.(req) ?? null;
  await enforceRateLimit(deps.store, RATE_LIMITS.trackingPerClient, client);
  const input = await parseJson(req, schema, "Invalid confirmation");
  await enforceRateLimit(deps.store, RATE_LIMITS.reporterActionPerToken, input.token);
  if (input.choice === "not_fixed" && !input.explanation) return fail("An explanation is required when the fix did not work", 400);
  const { store } = deps;
  const { submission, issue: loaded } = await loadTrackingContext(store, input.token);

  const duplicate = await store.transaction(async (tx) => {
    const issue = (await tx.lock("issues", loaded.id))!;
    if (await tx.first("reporter_messages", { submission_id: submission.id, idempotency_key: input.idempotencyKey })) return true;
    if (issue.status !== "resolved" || issue.resolution_confirmation_status !== "pending") {
      throw new HttpError(409, "This resolution is not awaiting confirmation");
    }
    const nowIso = new Date().toISOString();
    const fixed = input.choice === "fixed";
    const body = fixed ? "I confirm this is fixed." : input.explanation!;
    const message = await tx.insert("reporter_messages", {
      project_id: issue.project_id, submission_id: submission.id, issue_id: issue.id,
      sender_type: "reporter", sender_user_id: "reporter", message_type: fixed ? "resolution_confirmation" : "reopen_explanation",
      body, visibility: "public", is_read_by_owner: false, is_read_by_reporter: true, idempotency_key: input.idempotencyKey,
    });
    const updated = await tx.update("issues", issue.id, resolutionConfirmationPatch(input.choice, nowIso));
    const event = await tx.insert("activity_events", {
      project_id: issue.project_id, issue_id: issue.id, submission_id: submission.id,
      event_type: fixed ? "resolution_confirmed" : "resolution_rejected", actor_type: "reporter", actor_id: "reporter",
      public_message: fixed ? "The reporter confirmed the fix." : "The reporter said the fix did not work.",
    });
    if (!fixed) {
      await tx.insert("activity_events", {
        project_id: issue.project_id, issue_id: issue.id, submission_id: submission.id, event_type: "issue_reopened",
        actor_type: "system", actor_id: "system", public_message: "The issue was reopened.", metadata: { fromStatus: "resolved", toStatus: "reopened" },
      });
      await recalculateIssue(tx, issue.id, { reopened: true, dispatchGate: dispatchGate(deps) });
    }
    const project = await tx.get("projects", issue.project_id);
    if (project) {
      await bestEffortEnqueueAndDispatch(tx, {
        project, issue: updated, templateKey: "owner_reporter_reply", recipientType: "owner",
        dedupeKey: notificationDedupeKey("reporter_reply", [message.id, project.owner_id]),
        activityEventId: event.id, reporterMessageId: message.id,
        payload: { productName: project.name, issueTitle: updated.title, status: fixed ? "resolved" : "reopened", message: safeExcerpt(body) },
      }, dispatchGate(deps));
    }
    return false;
  });
  const issue = (await store.get("issues", loaded.id))!;
  return json({ success: true, duplicate, tracking: await buildTrackingProjection(store, submission, issue) });
};
