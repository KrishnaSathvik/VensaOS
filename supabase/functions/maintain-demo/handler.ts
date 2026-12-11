import { z } from "../_shared/deps.ts";
import { DEMO_ISSUES, DEMO_PRODUCT, DEMO_SLUG, DEMO_SUBMISSIONS, demoFixtureValid } from "../_shared/demo-fixture.ts";
import type { Row, Store, Table, Where } from "../_shared/db.ts";
import { fail, json, parseJson, requireUser, type Handler } from "../_shared/runtime.ts";

const schema = z.object({ action: z.enum(["seed", "reset", "verify"]), projectId: z.string().uuid() });
const FIXED_TIME = "2026-07-27T12:00:00.000Z";

async function ensure(store: Store, table: Table, where: Where, values: Row): Promise<Row> {
  return (await store.first(table, where)) ?? await store.insert(table, values);
}

async function seed(store: Store, project: Row) {
  const projectId = project.id as string;
  const issues: Row[] = [];
  for (const issue of DEMO_ISSUES) {
    issues.push(await ensure(store, "issues", { project_id: projectId, public_code: issue.public_code }, {
      ...issue, priority_explanation: [...issue.priority_explanation], project_id: projectId,
      first_seen_at: FIXED_TIME, last_seen_at: FIXED_TIME, reproducibility: "confirmed",
      core_workflow_blocked: issue.public_code === "FI-DEMO01",
    }));
  }
  const submissions: Row[] = [];
  for (const submission of DEMO_SUBMISSIONS) {
    submissions.push(await ensure(store, "feedback_submissions", { project_id: projectId, submission_key: submission.submission_key }, {
      ...submission, project_id: projectId, created_at: FIXED_TIME, context_included: true,
    }));
  }
  for (let index = 0; index < submissions.length; index++) {
    const issue = index < 3 ? issues[0] : issues[1];
    await ensure(store, "issue_reports", { submission_id: submissions[index].id }, {
      project_id: projectId, issue_id: issue.id, submission_id: submissions[index].id,
      similarity_score: index === 2 ? 0.91 : 1,
      matching_reasons: index === 2 ? ["Mobile composer overlaps newest message"] : ["Initial representative report"],
      grouping_method: index === 2 ? "automatic" : "manual_initial", review_status: "accepted", created_at: FIXED_TIME,
    });
  }
  await ensure(store, "duplicate_suggestions", { submission_id: submissions[3].id, candidate_issue_id: issues[0].id }, {
    project_id: projectId, submission_id: submissions[3].id, source_issue_id: issues[1].id, candidate_issue_id: issues[0].id,
    similarity_score: 0.72, matching_reasons: ["Both occur on older mobile devices"], conflicting_evidence: ["Different product areas"],
    threshold_version: "demo-v1", status: "pending", created_at: FIXED_TIME,
  });
  const messages = [
    { key: "demo-owner-request", sender_type: "owner", message_type: "request_information", body: "Does this still happen after reopening the conversation?" },
    { key: "demo-reporter-reply", sender_type: "reporter", message_type: "reporter_follow_up", body: "Yes. It happens again after reopening the conversation." },
  ];
  for (const message of messages) {
    await ensure(store, "reporter_messages", { submission_id: submissions[0].id, idempotency_key: message.key }, {
      project_id: projectId, submission_id: submissions[0].id, issue_id: issues[0].id, sender_type: message.sender_type,
      message_type: message.message_type, body: message.body, visibility: "public", idempotency_key: message.key, created_at: FIXED_TIME,
    });
  }
  await ensure(store, "notification_deliveries", { project_id: projectId, dedupe_key: "demo:failed:no-send" }, {
    project_id: projectId, issue_id: issues[0].id, recipient_type: "owner", template_key: "owner_critical_issue", channel: "email",
    dedupe_key: "demo:failed:no-send", status: "failed", attempt_count: 1, last_error_code: "demo_fixture",
    last_error_message: "Representative failed delivery; no provider call occurred.", payload: { productName: DEMO_PRODUCT }, created_at: FIXED_TIME,
  });
}

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const input = await parseJson(req, schema, "Invalid maintenance request");
  const project = await deps.store.get("projects", input.projectId);
  if (!project || project.slug !== DEMO_SLUG || project.name !== DEMO_PRODUCT || project.owner_id !== owner) {
    return fail("Demo project ownership check failed", 403);
  }
  if (!demoFixtureValid()) return fail("Demo fixture is invalid", 500);
  if (input.action !== "verify") {
    await deps.store.transaction(async (tx) => {
      if (input.action === "reset") {
        // Children cascade from issues and submissions; deliveries are project-scoped.
        await tx.sql`delete from public.notification_deliveries where project_id = ${project.id}`;
        await tx.sql`delete from public.feedback_submissions where project_id = ${project.id}`;
        await tx.sql`delete from public.issues where project_id = ${project.id}`;
      }
      await seed(tx, project);
    });
  }
  const [issues, submissions, suggestions] = await Promise.all([
    deps.store.count("issues", { project_id: project.id }),
    deps.store.count("feedback_submissions", { project_id: project.id }),
    deps.store.count("duplicate_suggestions", { project_id: project.id }),
  ]);
  return json({
    success: true, valid: issues === 2 && submissions === 4 && suggestions === 1,
    project: { name: project.name, slug: project.slug }, counts: { issues, submissions, suggestions },
    deliveryEvidence: "No email delivery is claimed by this fixture.",
  });
};
