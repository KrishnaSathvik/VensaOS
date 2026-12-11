import { z } from "../_shared/deps.ts";
import { assertTransition, isIssueStatus, transitionEventType, transitionRequirementError, transitionTimestamps } from "../_shared/issue-state-machine.ts";
import { recalculateIssue } from "../_shared/issue-operations.ts";
import { bestEffortEnqueueAndDispatch } from "../_shared/notification-dispatch.ts";
import { notificationDedupeKey, reporterEmailEligible, safeExcerpt, type NotificationTemplate } from "../_shared/notifications.ts";
import { validateDuplicateTarget } from "../_shared/reporter-workflow.ts";
import { canAccessProject, dispatchGate, HttpError, json, parseJson, requireUser, type Handler } from "../_shared/runtime.ts";
import type { Row, Store } from "../_shared/db.ts";

const schema = z.object({
  issueId: z.string().uuid(),
  status: z.string().min(1),
  publicMessage: z.string().trim().min(1).max(4000).optional(),
  internalNote: z.string().trim().min(1).max(4000).optional(),
  reason: z.string().trim().min(1).max(2000).optional(),
  directResolutionOverrideReason: z.string().trim().min(1).max(2000).optional(),
  duplicateOfIssueId: z.string().uuid().optional(),
  assigneeId: z.string().max(320).optional(),
});

function reporterTemplate(status: string): NotificationTemplate | null {
  if (status === "needs_info") return "reporter_information_requested";
  if (status === "resolved") return "reporter_issue_resolved";
  if (status === "reopened") return "reporter_issue_reopened";
  if (["planned", "in_progress", "testing"].includes(status)) return "reporter_status_update";
  return null;
}

async function createMessages(tx: Store, issue: Row, owner: string, body: string, messageType: string, visibility: "public" | "internal"): Promise<Row[]> {
  const links = await tx.sql`select submission_id from public.issue_reports where issue_id = ${issue.id} and review_status <> 'rejected' order by created_at` as Row[];
  const targets = visibility === "public" ? links : links.slice(0, 1);
  const messages: Row[] = [];
  for (const link of targets) {
    messages.push(await tx.insert("reporter_messages", {
      project_id: issue.project_id, submission_id: link.submission_id, issue_id: issue.id,
      sender_type: "owner", sender_user_id: owner, message_type: messageType, body, visibility,
      is_read_by_owner: true, is_read_by_reporter: false,
    }));
  }
  return messages;
}

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const input = await parseJson(req, schema, "Invalid issue update");
  if (!isIssueStatus(input.status)) throw new HttpError(400, "Invalid issue update");
  const targetStatus = input.status;
  const gate = dispatchGate(deps);

  const updated = await deps.store.transaction(async (tx) => {
    const issue = await tx.lock("issues", input.issueId);
    if (!issue || !(await canAccessProject(tx, owner, issue.project_id))) throw new HttpError(404, "Issue not found");
    const project = (await tx.get("projects", issue.project_id))!;

    const noteOnly = issue.status === targetStatus && !!(input.publicMessage || input.internalNote);
    if (!noteOnly) {
      try { assertTransition(issue.status, targetStatus, { directResolutionOverrideReason: input.directResolutionOverrideReason }); }
      catch (error) { throw new HttpError(409, (error as Error).message); }
      const requirement = transitionRequirementError(targetStatus, input);
      if (requirement) throw new HttpError(400, requirement);
    }

    let duplicateTarget: Row | null = null;
    if (!noteOnly && targetStatus === "duplicate") {
      duplicateTarget = await tx.get("issues", input.duplicateOfIssueId!);
      const duplicateError = validateDuplicateTarget(issue, duplicateTarget);
      if (duplicateError) throw new HttpError(400, duplicateError);
    }

    const nowIso = new Date().toISOString();
    let current = issue;
    let sourceEvent: Row | null = null;
    if (!noteOnly) {
      const patch = transitionTimestamps(issue.status, targetStatus, nowIso, issue);
      Object.assign(patch, {
        status_reason: input.reason ?? input.directResolutionOverrideReason ?? null,
        last_owner_activity_at: nowIso,
        assignee_id: input.assigneeId ?? issue.assignee_id,
      });
      if (targetStatus === "resolved") patch.public_resolution_note = input.publicMessage;
      if (targetStatus === "duplicate") patch.duplicate_of_issue_id = duplicateTarget!.id;
      current = await tx.update("issues", issue.id, patch);
      sourceEvent = await tx.insert("activity_events", {
        project_id: issue.project_id, issue_id: issue.id,
        event_type: transitionEventType(issue.status, targetStatus), actor_type: "owner", actor_id: owner,
        public_message: targetStatus === "resolved" ? input.publicMessage : undefined,
        internal_message: `Status changed from ${issue.status} to ${targetStatus}.`,
        metadata: { fromStatus: issue.status, toStatus: targetStatus, canonicalPublicCode: duplicateTarget?.public_code },
      });
      if (["resolved", "reopened"].includes(targetStatus)) current = await recalculateIssue(tx, issue.id, { reopened: targetStatus === "reopened", dispatchGate: gate });
    }

    if (input.publicMessage) {
      const messageType = targetStatus === "needs_info" ? "request_information" : targetStatus === "resolved" ? "resolution_note" : "public_update";
      const messages = await createMessages(tx, issue, owner, input.publicMessage, messageType, "public");
      // A needs-info or resolve transition event already represents the deliberate public message.
      if (noteOnly || !["needs_info", "resolved"].includes(targetStatus)) {
        sourceEvent = await tx.insert("activity_events", {
          project_id: issue.project_id, issue_id: issue.id, event_type: "public_update_added",
          actor_type: "owner", actor_id: owner, public_message: input.publicMessage,
        });
      }
      const template = reporterTemplate(targetStatus);
      if (template && sourceEvent) {
        for (const message of messages) {
          const submission = await tx.get("feedback_submissions", message.submission_id);
          if (!submission) continue;
          const delivery = await bestEffortEnqueueAndDispatch(tx, {
            project, issue: current, submission, templateKey: template, recipientType: "reporter",
            dedupeKey: notificationDedupeKey("reporter_status", [sourceEvent.id, submission.id]),
            activityEventId: sourceEvent.id, reporterMessageId: message.id,
            payload: { productName: project.name, issueTitle: current.title, status: current.status, message: safeExcerpt(input.publicMessage) },
          }, gate);
          if (!delivery && !reporterEmailEligible(project, submission)) {
            await tx.insert("activity_events", {
              project_id: issue.project_id, issue_id: issue.id, submission_id: submission.id,
              event_type: "notification_skipped", actor_type: "system", actor_id: "system",
              internal_message: "Reporter did not opt in", metadata: { templateKey: template, reason: "reporter_consent_missing" },
            });
          }
        }
      }
    }
    if (input.internalNote) {
      await createMessages(tx, issue, owner, input.internalNote, "public_update", "internal");
      await tx.insert("activity_events", {
        project_id: issue.project_id, issue_id: issue.id, event_type: "internal_note_added",
        actor_type: "owner", actor_id: owner, internal_message: "Internal note added.",
      });
    }
    return current;
  });
  return json({ success: true, issue: updated });
};
