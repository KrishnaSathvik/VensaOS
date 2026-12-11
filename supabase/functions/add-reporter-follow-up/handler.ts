import { z } from "../_shared/deps.ts";
import { enforceRateLimit, RATE_LIMITS } from "../_shared/abuse.ts";
import { MAX_ATTACHMENTS } from "../_shared/attachment-security.ts";
import { isIssueStatus, transitionTimestamps } from "../_shared/issue-state-machine.ts";
import { recalculateIssue } from "../_shared/issue-operations.ts";
import { bestEffortEnqueueAndDispatch } from "../_shared/notification-dispatch.ts";
import { notificationDedupeKey, safeExcerpt } from "../_shared/notifications.ts";
import { followUpAttachmentBelongsToReporter, followUpNextStatus, loadTrackingContext } from "../_shared/reporter-workflow.ts";
import { buildTrackingProjection } from "../_shared/tracking-projection.ts";
import { dispatchGate, fail, HttpError, json, parseJson, type Handler } from "../_shared/runtime.ts";
import type { Row } from "../_shared/db.ts";

const schema = z.object({
  token: z.string().min(1).max(200), idempotencyKey: z.string().uuid(), body: z.string().trim().min(1).max(5000),
  resolvedFollowUpType: z.enum(["general", "not_fixed"]).optional(),
  attachmentIds: z.array(z.string().uuid()).max(MAX_ATTACHMENTS).default([]),
});

export const handler: Handler = async (req, deps) => {
  const client = await deps.clientKey?.(req) ?? null;
  await enforceRateLimit(deps.store, RATE_LIMITS.trackingPerClient, client);
  const input = await parseJson(req, schema, "Invalid follow-up");
  await enforceRateLimit(deps.store, RATE_LIMITS.reporterActionPerToken, input.token);
  const { store } = deps;
  const { submission, issue: loaded } = await loadTrackingContext(store, input.token);
  const attachmentIds = [...new Set(input.attachmentIds)];
  if (attachmentIds.length !== input.attachmentIds.length) return fail("Duplicate attachment association", 400);

  const result = await store.transaction(async (tx) => {
    const issue = (await tx.lock("issues", loaded.id))!;
    const prior = await tx.first("reporter_messages", { submission_id: submission.id, idempotency_key: input.idempotencyKey });
    if (prior) return { duplicate: true };
    if (issue.status === "resolved" && !input.resolvedFollowUpType) {
      throw new HttpError(400, "Choose whether this is a general follow-up or the fix did not work");
    }
    const attachments = attachmentIds.length ? await tx.find("feedback_attachments", { id: attachmentIds }) : [];
    if (attachments.length !== attachmentIds.length || attachments.some((item) => !followUpAttachmentBelongsToReporter(item, submission.id, input.idempotencyKey))) {
      throw new HttpError(400, "Invalid attachment association");
    }
    const nowIso = new Date().toISOString();
    const rejectingFix = issue.status === "resolved" && input.resolvedFollowUpType === "not_fixed";
    const message = await tx.insert("reporter_messages", {
      project_id: issue.project_id, submission_id: submission.id, issue_id: issue.id,
      sender_type: "reporter", sender_user_id: "reporter", message_type: rejectingFix ? "reopen_explanation" : "reporter_follow_up",
      body: input.body, visibility: "public", is_read_by_owner: false, is_read_by_reporter: true, idempotency_key: input.idempotencyKey,
    });
    if (attachmentIds.length) {
      await tx.sql`update public.feedback_attachments set reporter_message_id = ${message.id}, attachment_purpose = 'reporter_follow_up'
        where id in ${tx.sql(attachmentIds)}`;
    }
    const nextStatus = followUpNextStatus(issue.status, input.resolvedFollowUpType);
    const patch: Row = { last_reporter_activity_at: nowIso };
    if (nextStatus !== issue.status && isIssueStatus(issue.status) && isIssueStatus(nextStatus)) Object.assign(patch, transitionTimestamps(issue.status, nextStatus, nowIso, issue));
    if (rejectingFix) Object.assign(patch, { resolution_confirmation_status: "not_fixed", was_reopened: true });
    const updated = await tx.update("issues", issue.id, patch);
    const event = await tx.insert("activity_events", {
      project_id: issue.project_id, issue_id: issue.id, submission_id: submission.id,
      event_type: "reporter_follow_up", actor_type: "reporter", actor_id: "reporter",
      public_message: rejectingFix ? "The reporter said the fix did not work." : "The reporter added a follow-up.",
      metadata: { statusChanged: nextStatus !== issue.status, toStatus: nextStatus },
    });
    if (nextStatus !== issue.status) {
      await tx.insert("activity_events", {
        project_id: issue.project_id, issue_id: issue.id, submission_id: submission.id,
        event_type: rejectingFix ? "issue_reopened" : "issue_status_changed", actor_type: "system", actor_id: "system",
        public_message: rejectingFix ? "The issue was reopened." : "The issue is open for review.",
        metadata: { fromStatus: issue.status, toStatus: nextStatus },
      });
    }
    const project = await tx.get("projects", issue.project_id);
    if (project) {
      await bestEffortEnqueueAndDispatch(tx, {
        project, issue: updated, templateKey: "owner_reporter_reply", recipientType: "owner",
        dedupeKey: notificationDedupeKey("reporter_reply", [message.id, project.owner_id]),
        activityEventId: event.id, reporterMessageId: message.id,
        payload: { productName: project.name, issueTitle: updated.title, status: nextStatus, message: safeExcerpt(input.body) },
      }, dispatchGate(deps));
    }
    if (rejectingFix) await recalculateIssue(tx, issue.id, { reopened: true, dispatchGate: dispatchGate(deps) });
    return { duplicate: false };
  });
  const issue = (await store.get("issues", loaded.id))!;
  return json({ success: true, duplicate: result.duplicate, tracking: await buildTrackingProjection(store, submission, issue) });
};
