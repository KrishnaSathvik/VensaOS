import { assert, assertEquals } from "jsr:@std/assert@1";
import { buildTrackingProjection } from "./tracking-projection.ts";
import { createIssueForSubmission } from "./issue-operations.ts";
import { createProject, createSubmission, createUser, dbTest } from "../_testing/db.ts";

dbTest("tracking projection excludes internal AI fields and other reporters", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const submission = await createSubmission(store, project.id, {
    description: "Export broken", ai_confidence: 0.99, ai_severity_reasons: ["secret"], ai_analysis_mode: "ai",
    processing_error: "model failed", reporter_email: "reporter@example.com",
  });
  const other = await createSubmission(store, project.id, { description: "Other reporter" });
  const issue = await createIssueForSubmission(store, submission);
  await store.insert("reporter_messages", { project_id: project.id, submission_id: other.id, issue_id: issue.id, sender_type: "owner", message_type: "public_update", body: "For someone else", visibility: "public" });
  await store.insert("reporter_messages", { project_id: project.id, submission_id: submission.id, issue_id: issue.id, sender_type: "owner", message_type: "public_update", body: "Internal note", visibility: "internal" });
  await store.insert("reporter_messages", { project_id: project.id, submission_id: submission.id, issue_id: issue.id, sender_type: "owner", message_type: "public_update", body: "We are on it", visibility: "public" });
  await store.insert("activity_events", { project_id: project.id, submission_id: submission.id, event_type: "feedback_received", actor_type: "reporter", public_message: "Your feedback was received." });

  const projection = await buildTrackingProjection(store, submission, issue);
  const serialized = JSON.stringify(projection);
  for (const secret of ["ai_confidence", "severity_reasons", "model failed", "reporter@example.com", "priority_changed", "For someone else", "Internal note", owner.id]) {
    assert(!serialized.includes(secret), `must not expose ${secret}`);
  }
  assertEquals((projection.publicMessages as unknown[]).length, 1);
  assertEquals((projection.publicActivityEvents as unknown[]).length, 1);
  assertEquals(projection.publicIssueCode, issue.public_code);
});
