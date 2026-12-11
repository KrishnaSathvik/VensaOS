import { z } from "../_shared/deps.ts";
import { processFeedbackSubmission } from "../_shared/feedback-processing.ts";
import { canAccessProject, dispatchGate, fail, json, parseJson, requireUser, type Handler } from "../_shared/runtime.ts";

// Reprocessing is an owner action. New reports are processed inline by submit-feedback
// and pending ones are swept by the scheduled job.
const schema = z.object({ submissionId: z.string().uuid(), retry: z.boolean().optional(), forceFallback: z.boolean().optional() });

export const handler: Handler = async (req, deps) => {
  const ownerId = await requireUser(req, deps);
  const input = await parseJson(req, schema, "Invalid processing request");
  const submission = await deps.store.get("feedback_submissions", input.submissionId);
  if (!submission || !(await canAccessProject(deps.store, ownerId, submission.project_id))) return fail("Submission not found", 404);
  const result = await processFeedbackSubmission({
    store: deps.store, submissionId: input.submissionId, llm: deps.llm, embedder: deps.embedder, storage: deps.storage,
    // Access was checked above: the owner or a team member may retry.
    ownerId: submission.owner_id,
    retry: input.retry === true, forceFallback: input.forceFallback === true, dispatchGate: dispatchGate(deps),
  });
  if (!result.success) {
    const status = result.error?.includes("already processing") ? 409 : result.error?.includes("Only the project owner") ? 403 : 500;
    return fail(status === 500 ? "Processing failed. The report was kept and can be retried." : result.error!, status);
  }
  return json({
    success: true, idempotent: result.idempotent, outcome: result.outcome, issueId: result.issueId,
    analysisMode: result.analysisMode, duplicateMode: result.duplicateMode,
  });
};
