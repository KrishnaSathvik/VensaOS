import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { applyOwnerClassificationCorrection } from "./classification-correction.ts";
import { createIssueForSubmission } from "./issue-operations.ts";
import { createProject, createSubmission, createUser, dbTest } from "../_testing/db.ts";

dbTest("owner classification correction updates issue and linked submissions", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const submission = await createSubmission(store, project.id, {
    description: "Export button does nothing", ai_category: "other", ai_product_area: "General",
    ai_severity: "low", ai_analysis_mode: "ai", ai_confidence: 0.9,
  });
  const issue = await createIssueForSubmission(store, submission, "open");
  const result = await applyOwnerClassificationCorrection(store, owner.id, {
    issueId: issue.id, feedbackType: "bug", category: "functionality", productArea: "Export", severity: "high",
  });
  assertEquals(result.issue.category, "functionality");
  assertEquals(result.issue.product_area, "Export");
  assertEquals(result.issue.severity, "high");
  const refreshed = (await store.get("feedback_submissions", submission.id))!;
  assertEquals(refreshed.ai_category, "functionality");
  assertEquals(refreshed.ai_severity, "high");
  assertEquals(refreshed.ai_analysis_mode, "owner_corrected");
  assertEquals(refreshed.ai_confidence, 0.9);
  assertEquals(refreshed.description, "Export button does nothing");
  assertEquals(await store.count("activity_events", { issue_id: issue.id, event_type: "classification_corrected" }), 1);
});

dbTest("another owner cannot correct the issue", async (store) => {
  const owner = await createUser(store);
  const other = await createUser(store);
  const project = await createProject(store, owner.id);
  const issue = await createIssueForSubmission(store, await createSubmission(store, project.id));
  await assertRejects(() => applyOwnerClassificationCorrection(store, other.id, { issueId: issue.id, severity: "critical" }));
  assertEquals((await store.get("issues", issue.id))?.severity, "medium");
});
