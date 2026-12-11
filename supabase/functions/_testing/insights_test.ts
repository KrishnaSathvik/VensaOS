// Phase 8: regression detection, proactive insights, weekly reports and Ask Vensa.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { createProject, createSubmission, createUser, dbTest, fixedAnalysis } from "./db.ts";
import { call, testDeps } from "./deps.ts";
import { randomIssueCode } from "../_shared/crypto.ts";
import { processFeedbackSubmission } from "../_shared/feedback-processing.ts";
import { computeInsights, prepareWeeklyReports, searchAnswer, weeklyReportDue } from "../_shared/insights.ts";
import { renderNotification } from "../_shared/notification-templates.ts";
import type { LlmAdapter } from "../_shared/llm.ts";
import type { Row, Store } from "../_shared/db.ts";
import { handler as askVensaHandler } from "../ask-vensa/handler.ts";
import { handler as getInsights } from "../get-insights/handler.ts";
import { handler as sendWeeklyReports } from "../send-weekly-reports/handler.ts";

const DAY = 24 * 60 * 60 * 1000;

async function issue(store: Store, project: Row, values: Row) {
  return await store.insert("issues", {
    project_id: project.id, owner_id: project.owner_id, public_code: randomIssueCode(),
    status: "open", ...values,
  });
}

function groupInto(issueId: string): LlmAdapter {
  return {
    invoke: (input) => Promise.resolve(String(input.prompt).includes("same underlying")
      ? { candidateIssueId: issueId, sameUnderlyingIssue: true, decision: "auto_group", confidence: 0.95, matchingReasons: ["same export button"], conflictingEvidence: [] }
      : fixedAnalysis()),
  };
}

dbTest("a report matching a resolved issue reopens it as a regression", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const first = await createSubmission(store, project.id, { description: "The export button does nothing after I select CSV." });
  const created = await processFeedbackSubmission({
    store, submissionId: first.id, trustedInline: true, llm: { invoke: () => Promise.resolve(fixedAnalysis({ confidence: 0.99 })) },
  });
  await store.update("issues", created.issueId!, { status: "resolved", resolved_at: new Date().toISOString() });

  const again = await createSubmission(store, project.id, { description: "CSV export does nothing again when clicked" });
  const result = await processFeedbackSubmission({ store, submissionId: again.id, trustedInline: true, llm: groupInto(created.issueId!) });
  assertEquals(result.outcome, "auto_group");
  const reopened = (await store.get("issues", created.issueId!))!;
  assertEquals(reopened.status, "reopened");
  assertEquals(reopened.was_reopened, true);
  assertEquals(reopened.regression_count, 1);
  assert(reopened.last_regression_at);
  assertEquals(reopened.resolution_confirmation_status, "not_fixed");
  assertEquals(await store.count("activity_events", { issue_id: reopened.id, event_type: "regression_detected" }), 1);
  assertEquals(await store.count("activity_events", { issue_id: reopened.id, event_type: "issue_reopened" }), 1);

  // Grouping into an issue that is already open is not a regression.
  const third = await createSubmission(store, project.id, { description: "Export still broken for CSV" });
  await processFeedbackSubmission({ store, submissionId: third.id, trustedInline: true, llm: groupInto(created.issueId!) });
  assertEquals((await store.get("issues", created.issueId!))!.regression_count, 1);
});

dbTest("insights flag regressions, spikes, stale high-priority work and waiting reviews", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const now = new Date();
  await issue(store, project, { title: "Export broken", last_regression_at: now.toISOString(), regression_count: 2, status: "reopened" });
  await issue(store, project, {
    title: "Checkout crashes", severity: "critical",
    created_at: new Date(now.getTime() - 10 * DAY).toISOString(), last_owner_activity_at: new Date(now.getTime() - 9 * DAY).toISOString(),
  });
  for (let i = 0; i < 3; i += 1) await createSubmission(store, project.id, { ai_product_area: "Billing" });
  const insights = await computeInsights(store, project.id, now);
  const kinds = insights.map((insight) => insight.kind);
  assertEquals(kinds.includes("regression"), true);
  assertEquals(kinds.includes("spike"), true);
  assertEquals(kinds.includes("stale_high_priority"), true);
  assert(insights.find((insight) => insight.kind === "regression")!.detail.includes("2 times"));

  const other = await createUser(store);
  const denied = await call(getInsights, testDeps(store), { projectId: project.id }, { user: other.id });
  assertEquals(denied.status, 404);
  const allowed = await call(getInsights, testDeps(store), { projectId: project.id }, { user: owner.id });
  assertEquals(allowed.status, 200);
  assertEquals(allowed.body.insights.length, insights.length);
});

Deno.test("weekly reports are due on Mondays at or after the digest hour", () => {
  const project = { weekly_report_enabled: true, digest_timezone: "UTC", digest_hour_local: 9 };
  assertEquals(weeklyReportDue(project, new Date("2026-12-14T09:30:00Z")), "2026-12-14");
  assertEquals(weeklyReportDue(project, new Date("2026-12-14T08:59:00Z")), null);
  assertEquals(weeklyReportDue(project, new Date("2026-12-15T10:00:00Z")), null);
  assertEquals(weeklyReportDue({ ...project, weekly_report_enabled: false }, new Date("2026-12-14T10:00:00Z")), null);
});

dbTest("weekly report queues once per week with stats and an optional AI narrative", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  await store.update("projects", project.id, { weekly_report_enabled: true, digest_timezone: "UTC", digest_hour_local: 9 });
  const monday = new Date("2026-12-14T10:00:00Z");
  await createSubmission(store, project.id, { created_at: "2026-12-10T12:00:00Z", ai_product_area: "Export" });
  const llm: LlmAdapter = { invoke: () => Promise.resolve({ narrative: "One new export report. Nothing urgent." }) };

  const first = await prepareWeeklyReports(store, llm, monday);
  assertEquals(first.queued, 1);
  const [delivery] = await store.find("notification_deliveries", { project_id: project.id, template_key: "owner_weekly_intelligence" });
  assertEquals(delivery.payload.message, "One new export report. Nothing urgent.");
  assert(String(delivery.payload.summary).includes("1 new reports"));
  const rendered = renderNotification({ templateKey: "owner_weekly_intelligence", payload: delivery.payload });
  assert(rendered.subject.startsWith("VensaOS weekly intelligence"));

  await store.update("projects", project.id, { last_weekly_scan_at: null });
  const second = await prepareWeeklyReports(store, null, new Date("2026-12-14T11:00:00Z"));
  assertEquals(second.queued, 0);
  assertEquals(second.duplicate, 1);

  const cron = await call(sendWeeklyReports, testDeps(store), {});
  assertEquals(cron.status, 401);
});

dbTest("weekly report skips a quiet week", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  await store.update("projects", project.id, { weekly_report_enabled: true });
  const result = await prepareWeeklyReports(store, null, new Date("2026-12-14T10:00:00Z"));
  assertEquals(result.skippedEmpty, 1);
  assertEquals(await store.count("notification_deliveries", { project_id: project.id }), 0);
});

Deno.test("search answers name the best match or fall back to top priorities", () => {
  const row = { public_code: "FI-7K2M9Q", title: "Export broken", status: "open", severity: "high", report_count: 3 };
  assert(searchAnswer([row], []).startsWith("The closest match is FI-7K2M9Q"));
  assert(searchAnswer([], [row]).startsWith("No issues closely match"));
  assertEquals(searchAnswer([], []), "There are no issues in this project yet.");
});

dbTest("Ask Vensa answers from project issues, validates citations and enforces ownership", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const exportIssue = await issue(store, project, { title: "CSV export button does nothing", description: "Export on reports never downloads", severity: "high", priority_score: 70 });
  await issue(store, project, { title: "Login page slow", description: "Sign in takes a long time", priority_score: 20 });
  const otherProject = await createProject(store, owner.id);
  const foreign = await issue(store, otherProject, { title: "CSV export foreign", description: "Different project" });

  const search = await call(askVensaHandler, testDeps(store), { projectId: project.id, question: "What is wrong with CSV export?" }, { user: owner.id });
  assertEquals(search.status, 200);
  assertEquals(search.body.mode, "search");
  assertEquals(search.body.issues[0].id, exportIssue.id);
  assert(!search.body.issues.some((item: Row) => item.id === foreign.id), "never crosses projects");

  let prompt = "";
  const llm: LlmAdapter = {
    invoke: (input) => {
      prompt = String(input.prompt);
      return Promise.resolve({ answer: `${exportIssue.public_code} is the export problem.`, citedIssueIds: [foreign.id, exportIssue.id] });
    },
  };
  const ai = await call(askVensaHandler, testDeps(store, { llm }), { projectId: project.id, question: "What is wrong with CSV export?" }, { user: owner.id });
  assertEquals(ai.body.mode, "ai");
  assertEquals(ai.body.issues.map((item: Row) => item.id), [exportIssue.id], "citations outside the context are dropped");
  assert(prompt.includes("<question>") && !prompt.includes(foreign.id));

  const invalid = await call(askVensaHandler, testDeps(store, { llm: { invoke: () => Promise.resolve({ wrong: true }) } }),
    { projectId: project.id, question: "What is wrong with CSV export?" }, { user: owner.id });
  assertEquals(invalid.body.mode, "search", "invalid model output falls back to search");

  const stranger = await createUser(store);
  const denied = await call(askVensaHandler, testDeps(store), { projectId: project.id, question: "What is wrong?" }, { user: stranger.id });
  assertEquals(denied.status, 404);
  const tooShort = await call(askVensaHandler, testDeps(store), { projectId: project.id, question: "?" }, { user: owner.id });
  assertEquals(tooShort.status, 400);
});
