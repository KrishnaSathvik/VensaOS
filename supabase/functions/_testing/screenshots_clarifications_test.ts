// Phase 6: screenshot intelligence and reporter clarification questions (mocked model only).
import { assert, assertEquals } from "jsr:@std/assert@1";
import { dbTest, createProject, createUser } from "./db.ts";
import { call, testDeps } from "./deps.ts";
import type { LlmAdapter, LlmRequest } from "../_shared/llm.ts";
import type { ReportAnalysis } from "../_shared/feedback-intelligence.ts";
import { processFeedbackSubmission } from "../_shared/feedback-processing.ts";
import { deterministicQuestion, maybeAskClarification, missingDetail } from "../_shared/clarification.ts";
import { handler as submitFeedback } from "../submit-feedback/handler.ts";
import { handler as accessTracking } from "../access-tracking-page/handler.ts";

const ANALYSIS: ReportAnalysis = {
  summary: "s", feedbackType: "bug", category: "functionality", productArea: "A", severity: "medium", severityReasons: [],
  keywords: [], reproducibility: "likely", coreWorkflowBlocked: false, confidence: 0.5,
};

const DESCRIPTION = "Saving the profile form fails with a red error banner.";

/** Mocked model answering each task; records every request. */
function mockModel(seen: LlmRequest[]): LlmAdapter {
  return {
    invoke(input) {
      seen.push(input);
      switch (input.task) {
        case "screenshot_analysis":
          return Promise.resolve({ summary: "Profile form with a red banner above the Save button.", visibleErrors: ["Error 500: could not save profile"] });
        case "classification":
          return Promise.resolve({
            summary: "Profile save fails with error 500", feedbackType: "bug", category: "functionality", productArea: "Profile",
            severity: "high", severityReasons: ["Users cannot save their profile"], keywords: ["profile", "save"],
            reproducibility: "likely", coreWorkflowBlocked: false, confidence: 0.6,
          });
        case "clarification":
          return Promise.resolve({ needed: true, question: "Which fields did you change before pressing Save?" });
        default:
          return Promise.reject(new Error(`unexpected task ${input.task}`));
      }
    },
  };
}

async function pendingReportWithScreenshot(store: any, deps: any, slug: string, projectValues: Record<string, unknown> = {}) {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id, { slug, ...projectValues });
  const submitted = await call(submitFeedback, deps, { projectSlug: slug, submissionKey: crypto.randomUUID(), type: "bug", description: DESCRIPTION });
  assertEquals(submitted.status, 200);
  const [submission] = await store.find("feedback_submissions", { project_id: project.id });
  await store.sql`delete from public.reporter_messages where project_id = ${project.id}`;
  await store.sql`delete from public.issues where project_id = ${project.id}`;
  await store.sql`update public.feedback_submissions set processing_status = 'pending' where id = ${submission.id}`;
  const path = `${project.id}/${submission.submission_key}/shot.png`;
  await deps.storage.upload(path, new Blob([new Uint8Array([137, 80, 78, 71])]), "image/png");
  await store.insert("feedback_attachments", {
    project_id: project.id, submission_id: submission.id, submission_key: submission.submission_key,
    attachment_key: crypto.randomUUID(), storage_path: path, file_name: "shot.png", mime_type: "image/png",
    size_bytes: 4, source: "browse", upload_status: "completed",
  });
  return { project, submission, token: submitted.body.trackingToken as string };
}

dbTest("screenshots are analysed, stored, and given to classification", async (store) => {
  const deps = testDeps(store);
  const { submission } = await pendingReportWithScreenshot(store, deps, "shots");
  const seen: LlmRequest[] = [];
  const result = await processFeedbackSubmission({ store, submissionId: submission.id, llm: mockModel(seen), storage: deps.storage, trustedInline: true });
  assertEquals(result.success, true, result.error);
  const shotCall = seen.find((r) => r.task === "screenshot_analysis")!;
  assertEquals(shotCall.images?.length, 1);
  assertEquals(shotCall.images?.[0].mediaType, "image/png");
  const classification = seen.find((r) => r.task === "classification")!;
  assert(classification.prompt.includes("Error 500: could not save profile"));
  const updated = await store.get("feedback_submissions", submission.id);
  assertEquals(updated!.ai_visible_errors, ["Error 500: could not save profile"]);
  assert(!seen.some((r) => r.task === "clarification"), "clarifications are off unless the project opts in");
});

dbTest("opted-in projects ask the reporter one question, shown on the tracking page", async (store) => {
  const deps = testDeps(store);
  const { submission, token } = await pendingReportWithScreenshot(store, deps, "clarify", { reporter_clarifications_enabled: true });
  const seen: LlmRequest[] = [];
  const result = await processFeedbackSubmission({ store, submissionId: submission.id, llm: mockModel(seen), storage: deps.storage, trustedInline: true });
  assertEquals(result.success, true, result.error);
  const messages = await store.find("reporter_messages", { submission_id: submission.id, message_type: "clarification_question" });
  assertEquals(messages.length, 1);
  assertEquals(messages[0].body, "Which fields did you change before pressing Save?");
  const tracking = await call(accessTracking, deps, { token });
  assert(JSON.stringify(tracking.body).includes("Which fields did you change"));

  // Asking again for the same report is a no-op.
  const issueId = messages[0].issue_id;
  const again = await maybeAskClarification({ store, submission: (await store.get("feedback_submissions", submission.id))!, issueId, analysis: ANALYSIS, llm: null });
  assertEquals(again, false);
  assertEquals(await store.count("reporter_messages", { submission_id: submission.id, message_type: "clarification_question" }), 1);
});

dbTest("without AI the template question asks for reproduction steps", async (store) => {
  const owner = await createUser(store);
  await createProject(store, owner.id, { slug: "template", reporter_clarifications_enabled: true });
  const deps = testDeps(store);
  const submitted = await call(submitFeedback, deps, { projectSlug: "template", submissionKey: crypto.randomUUID(), type: "bug", description: DESCRIPTION });
  const tracking = await call(accessTracking, deps, { token: submitted.body.trackingToken });
  assert(JSON.stringify(tracking.body).includes(deterministicQuestion("steps")));
});

Deno.test("complete or non-bug reports need no clarification", () => {
  const analysis = ANALYSIS;
  assertEquals(missingDetail({ type: "feature" }, { ...analysis, feedbackType: "feature" }), null);
  assertEquals(missingDetail({ type: "bug", reproduction_steps: "1. open 2. click", expected_behavior: "It saves", page_url: "https://app.example.com/profile" }, analysis), null);
  assertEquals(missingDetail({ type: "bug", reproduction_steps: "1. open 2. click" }, analysis), "expected");
});
