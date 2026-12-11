import { z } from "../_shared/deps.ts";
import { applyOwnerClassificationCorrection } from "../_shared/classification-correction.ts";
import { createIssueForSubmission, moveSubmission, recalculateIssue } from "../_shared/issue-operations.ts";
import { assertTransition } from "../_shared/issue-state-machine.ts";
import { canAccessProject, HttpError, json, parseJson, requireUser, type Handler } from "../_shared/runtime.ts";
import type { Row, Store } from "../_shared/db.ts";

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("accept"), suggestionId: z.string().uuid() }),
  z.object({ action: z.literal("reject"), suggestionId: z.string().uuid() }),
  z.object({ action: z.literal("merge"), sourceIssueId: z.string().uuid(), targetIssueId: z.string().uuid() }),
  z.object({ action: z.literal("move"), submissionId: z.string().uuid(), targetIssueId: z.string().uuid() }),
  z.object({ action: z.literal("separate"), submissionId: z.string().uuid() }),
  z.object({
    action: z.literal("correct_classification"),
    issueId: z.string().uuid(),
    feedbackType: z.enum(["bug", "feature", "general"]).optional(),
    category: z.enum(["ui_ux", "functionality", "performance", "authentication", "data", "content", "other"]).optional(),
    productArea: z.string().trim().min(1).max(120).optional(),
    severity: z.enum(["critical", "high", "medium", "low"]).optional(),
  }),
]);

async function ownedIssue(tx: Store, id: string, owner: string): Promise<Row> {
  const issue = await tx.lock("issues", id);
  if (!issue || !(await canAccessProject(tx, owner, issue.project_id))) throw new HttpError(404, "Issue not found or access denied");
  return issue;
}

async function canonicalIssue(tx: Store, id: string, owner: string): Promise<Row> {
  const issue = await ownedIssue(tx, id, owner);
  if (issue.status === "duplicate") throw new HttpError(400, "Choose the canonical issue rather than another duplicate");
  return issue;
}

async function closeEmptyIssue(tx: Store, issueId: string, canonicalIssueId: string) {
  const issue = await recalculateIssue(tx, issueId);
  if ((issue.report_count ?? 0) === 0 && issue.status !== "duplicate") {
    assertTransition(issue.status, "duplicate");
    await tx.update("issues", issueId, { status: "duplicate", duplicate_of_issue_id: canonicalIssueId });
  }
}

async function rejectPendingSuggestions(tx: Store, submissionId: string, owner: string) {
  await tx.sql`update public.duplicate_suggestions set status = 'rejected', reviewed_by = ${owner}, reviewed_at = now()
    where submission_id = ${submissionId} and status = 'pending'`;
}

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const input = await parseJson(req, schema, "Invalid grouping action");

  if (input.action === "correct_classification") {
    if (!input.feedbackType && !input.category && !input.productArea && !input.severity) {
      throw new HttpError(400, "Provide at least one classification field to correct");
    }
    try {
      const { issue } = await applyOwnerClassificationCorrection(deps.store, owner, input);
      return json({ success: true, issueId: issue.id, issue });
    } catch (error) {
      if ((error as Error).message.includes("access denied")) throw new HttpError(404, "Issue not found or access denied");
      if ((error as Error).message.includes("Product area")) throw new HttpError(400, (error as Error).message);
      throw error;
    }
  }

  const result = await deps.store.transaction(async (tx): Promise<Row> => {
    if (input.action === "accept" || input.action === "reject") {
      const suggestion = await tx.lock("duplicate_suggestions", input.suggestionId);
      if (!suggestion || !(await canAccessProject(tx, owner, suggestion.project_id))) throw new HttpError(404, "Suggestion not found or access denied");
      if (suggestion.status !== "pending") return { success: true, idempotent: true, suggestion };
      if (input.action === "reject") {
        const updated = await tx.update("duplicate_suggestions", suggestion.id, { status: "rejected", reviewed_by: owner, reviewed_at: new Date().toISOString() });
        await tx.insert("activity_events", {
          project_id: suggestion.project_id, issue_id: suggestion.source_issue_id, submission_id: suggestion.submission_id,
          event_type: "duplicate_rejected", actor_type: "owner", actor_id: owner,
          internal_message: "Duplicate suggestion rejected; the report remains separate.",
        });
        return { success: true, suggestion: updated };
      }
      await canonicalIssue(tx, suggestion.candidate_issue_id, owner);
      await moveSubmission(tx, suggestion.submission_id, suggestion.candidate_issue_id, "manual", {
        confidence: suggestion.similarity_score, matchingReasons: suggestion.matching_reasons, conflictingEvidence: suggestion.conflicting_evidence,
      });
      await closeEmptyIssue(tx, suggestion.source_issue_id, suggestion.candidate_issue_id);
      const updated = await tx.update("duplicate_suggestions", suggestion.id, { status: "accepted", reviewed_by: owner, reviewed_at: new Date().toISOString() });
      await tx.insert("activity_events", {
        project_id: suggestion.project_id, issue_id: suggestion.candidate_issue_id, submission_id: suggestion.submission_id,
        event_type: "duplicate_accepted", actor_type: "owner", actor_id: owner,
        internal_message: "Duplicate suggestion accepted and report moved to the candidate issue.",
      });
      return { success: true, suggestion: updated, issueId: suggestion.candidate_issue_id };
    }

    if (input.action === "merge") {
      if (input.sourceIssueId === input.targetIssueId) throw new HttpError(400, "Choose two different issues");
      const [firstId, secondId] = [input.sourceIssueId, input.targetIssueId].sort();
      await tx.lock("issues", firstId); await tx.lock("issues", secondId);
      const source = await ownedIssue(tx, input.sourceIssueId, owner);
      const target = await canonicalIssue(tx, input.targetIssueId, owner);
      if (source.project_id !== target.project_id) throw new HttpError(400, "Issues must belong to the same project");
      const links = await tx.find("issue_reports", { issue_id: source.id });
      for (const link of links) {
        await moveSubmission(tx, link.submission_id, target.id, "manual");
        await rejectPendingSuggestions(tx, link.submission_id, owner);
      }
      assertTransition(source.status, "duplicate");
      await tx.update("issues", source.id, { status: "duplicate", duplicate_of_issue_id: target.id });
      await recalculateIssue(tx, source.id);
      await recalculateIssue(tx, target.id);
      await tx.insert("activity_events", {
        project_id: source.project_id, issue_id: target.id, event_type: "issues_merged",
        actor_type: "owner", actor_id: owner, internal_message: `${source.public_code} merged into ${target.public_code}.`,
        metadata: { sourceIssueId: source.id, targetIssueId: target.id },
      });
      return { success: true, issueId: target.id };
    }

    if (input.action === "move") {
      const target = await canonicalIssue(tx, input.targetIssueId, owner);
      const submission = await tx.get("feedback_submissions", input.submissionId);
      if (!submission || submission.project_id !== target.project_id) throw new HttpError(404, "Report not found or access denied");
      const oldLinks = await tx.find("issue_reports", { submission_id: submission.id });
      await moveSubmission(tx, submission.id, target.id, "manual");
      await rejectPendingSuggestions(tx, submission.id, owner);
      for (const link of oldLinks) if (link.issue_id !== target.id) await closeEmptyIssue(tx, link.issue_id, target.id);
      await tx.insert("activity_events", {
        project_id: target.project_id, issue_id: target.id, submission_id: submission.id,
        event_type: "report_moved", actor_type: "owner", actor_id: owner, internal_message: `Report moved to ${target.public_code}.`,
      });
      return { success: true, issueId: target.id };
    }

    // separate
    const submission = await tx.lock("feedback_submissions", input.submissionId);
    if (!submission || !(await canAccessProject(tx, owner, submission.project_id))) throw new HttpError(404, "Report not found or access denied");
    const link = await tx.first("issue_reports", { submission_id: submission.id });
    if (!link) throw new HttpError(409, "Report is not linked to an issue");
    const oldIssue = await ownedIssue(tx, link.issue_id, owner);
    if (await tx.count("issue_reports", { issue_id: oldIssue.id }) === 1) return { success: true, idempotent: true, issueId: oldIssue.id };
    await tx.remove("issue_reports", link.id);
    const separated = await createIssueForSubmission(tx, submission, "unreviewed");
    await rejectPendingSuggestions(tx, submission.id, owner);
    await recalculateIssue(tx, oldIssue.id);
    await tx.insert("activity_events", {
      project_id: submission.project_id, issue_id: separated.id, submission_id: submission.id,
      event_type: "report_separated", actor_type: "owner", actor_id: owner,
      internal_message: `Report separated from ${oldIssue.public_code} into ${separated.public_code}.`,
    });
    return { success: true, issueId: separated.id };
  });
  return json(result);
};
