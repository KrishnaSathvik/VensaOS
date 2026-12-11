import { OWNER_CORRECTED_MODE } from "./feedback-fallback.ts";
import { recalculateIssue } from "./issue-operations.ts";
import type { Row, Store } from "./db.ts";
import { canAccessProject } from "./access.ts";

export const CATEGORY_VALUES = [
  "ui_ux", "functionality", "performance", "authentication", "data", "content", "other",
] as const;
export const SEVERITY_VALUES = ["critical", "high", "medium", "low"] as const;
export const FEEDBACK_TYPE_VALUES = ["bug", "feature", "general"] as const;

export interface ClassificationCorrectionInput {
  issueId: string;
  feedbackType?: (typeof FEEDBACK_TYPE_VALUES)[number];
  category?: (typeof CATEGORY_VALUES)[number];
  productArea?: string;
  severity?: (typeof SEVERITY_VALUES)[number];
}

export async function applyOwnerClassificationCorrection(
  store: Store,
  owner: string,
  input: ClassificationCorrectionInput,
): Promise<{ issue: Row; previous: Row }> {
  return await store.transaction(async (tx) => {
  const issue = await tx.lock("issues", input.issueId);
  if (!issue || !(await canAccessProject(tx, owner, issue.project_id))) throw new Error("Issue not found or access denied");

  const productArea = input.productArea?.trim();
  if (productArea !== undefined && (productArea.length < 1 || productArea.length > 120)) {
    throw new Error("Product area must be 1–120 characters");
  }

  const previous = {
    category: issue.category,
    product_area: issue.product_area,
    severity: issue.severity,
  };

  const issuePatch: Row = {};
  if (input.category) issuePatch.category = input.category;
  if (productArea !== undefined) issuePatch.product_area = productArea;
  if (input.severity) issuePatch.severity = input.severity;
  if (Object.keys(issuePatch).length) await tx.update("issues", issue.id, issuePatch);

  const submissions = await tx.sql`
    select s.* from public.issue_reports r join public.feedback_submissions s on s.id = r.submission_id
    where r.issue_id = ${issue.id} and r.review_status <> 'rejected'` as Row[];
  for (const submission of submissions) {
    if (submission.project_id !== issue.project_id) continue;
    const submissionPatch: Row = { ai_analysis_mode: OWNER_CORRECTED_MODE };
    if (input.feedbackType) submissionPatch.type = input.feedbackType;
    if (input.category) submissionPatch.ai_category = input.category;
    if (productArea !== undefined) submissionPatch.ai_product_area = productArea;
    if (input.severity) {
      submissionPatch.ai_severity = input.severity;
      submissionPatch.ai_severity_reasons = [
        "Owner corrected classification. Original automated reasons retained in activity history.",
      ];
    }
    await tx.update("feedback_submissions", submission.id, submissionPatch);
  }

  const updated = await recalculateIssue(tx, issue.id);
  await tx.insert("activity_events", {
    project_id: issue.project_id,
    issue_id: issue.id,
    event_type: "classification_corrected",
    actor_type: "owner",
    actor_id: owner,
    internal_message: "Owner corrected classification fields.",
    metadata: {
      previous,
      next: {
        feedbackType: input.feedbackType,
        category: input.category ?? updated.category,
        productArea: productArea ?? updated.product_area,
        severity: input.severity ?? updated.severity,
      },
      analysisMode: OWNER_CORRECTED_MODE,
    },
  });
  return { issue: updated, previous };
  });
}
