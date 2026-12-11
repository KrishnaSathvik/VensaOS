// Handler-level tests: real PostgreSQL, fake auth/storage/email, deterministic AI fallback.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { dbTest, createProject, createUser } from "./db.ts";
import { call, testDeps } from "./deps.ts";
import { handler as getPublicProject } from "../get-public-project/handler.ts";
import { handler as submitFeedback } from "../submit-feedback/handler.ts";
import { handler as accessTracking } from "../access-tracking-page/handler.ts";
import { handler as updateIssueStatus } from "../update-issue-status/handler.ts";
import { handler as confirmResolution } from "../confirm-resolution/handler.ts";
import { handler as processFeedback } from "../process-feedback/handler.ts";
import { handler as deleteProject } from "../delete-project/handler.ts";
import { handler as markRead } from "../mark-owner-messages-read/handler.ts";
import { handler as retryNotification } from "../retry-notification/handler.ts";
import { handler as updateSettings } from "../update-notification-settings/handler.ts";
import { handler as maintainDemo } from "../maintain-demo/handler.ts";
import { handler as processQueue } from "../process-notification-queue/handler.ts";
import { handler as sendDigests } from "../send-daily-digests/handler.ts";
import { handler as addFollowUp } from "../add-reporter-follow-up/handler.ts";
import { handler as runMaintenance } from "../run-free-maintenance/handler.ts";

const report = (slug: string, extra: Record<string, unknown> = {}) => ({
  projectSlug: slug, submissionKey: crypto.randomUUID(), type: "bug",
  description: "The CSV export button does nothing when I click it on the reports page.", ...extra,
});

dbTest("vertical slice: public report becomes an issue, owner resolves it, reporter confirms", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id, { name: "Acme", slug: "acme", notification_delivery_enabled: true });
  const deps = testDeps(store);

  const publicProject = await call(getPublicProject, deps, { slug: "acme" });
  assertEquals(publicProject.status, 200);
  assertEquals(publicProject.body.name ?? publicProject.body.project?.name, "Acme");
  assertEquals(JSON.stringify(publicProject.body).includes(owner.id), false, "owner id never leaves the backend");

  const submitted = await call(submitFeedback, deps, report("acme", { reporterEmail: "reporter@example.com", emailUpdatesEnabled: true }));
  assertEquals(submitted.status, 200);
  assertEquals(submitted.body.processingCompleted, true);
  assert(submitted.body.trackingToken);
  assert(/^FI-[0-9A-Z]{6}$/.test(submitted.body.publicCode));

  const tracking = await call(accessTracking, deps, { token: submitted.body.trackingToken });
  assertEquals(tracking.status, 200);
  assertEquals(tracking.body.publicIssueCode, submitted.body.publicCode);
  assertEquals(JSON.stringify(tracking.body).includes("reporter@example.com"), false);

  const issue = (await store.find("issues", { project_id: project.id }))[0];
  const resolved = await call(updateIssueStatus, deps, {
    issueId: issue.id, status: "resolved", publicMessage: "Fixed in the latest release.",
    directResolutionOverrideReason: "Verified by owner",
  }, { user: owner.id });
  assertEquals(resolved.status, 200, JSON.stringify(resolved.body));
  assertEquals(resolved.body.issue.status, "resolved");

  const afterResolve = await call(accessTracking, deps, { token: submitted.body.trackingToken });
  assertEquals(afterResolve.body.status, "resolved");
  assertEquals(afterResolve.body.publicResolutionNote, "Fixed in the latest release.");

  const confirmed = await call(confirmResolution, deps, { token: submitted.body.trackingToken, idempotencyKey: crypto.randomUUID(), choice: "fixed" });
  assertEquals(confirmed.status, 200, JSON.stringify(confirmed.body));
  assertEquals(confirmed.body.tracking.resolutionConfirmationStatus, "confirmed");

  const resolutionMail = await store.find("notification_deliveries", { project_id: project.id, template_key: "reporter_issue_resolved" });
  assertEquals(resolutionMail.length, 1);
  assertEquals(resolutionMail[0].status, "sent");
  assert(deps.sent.some((mail) => mail.to === "reporter@example.com"));
});

dbTest("submit-feedback is idempotent per submission key and rejects unknown projects", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id, { slug: "acme" });
  const deps = testDeps(store);
  const body = report("acme");
  const first = await call(submitFeedback, deps, body);
  const second = await call(submitFeedback, deps, body);
  assertEquals(first.body.duplicate, false);
  assertEquals(second.body.duplicate, true);
  assertEquals(second.body.trackingUrl, null);
  assertEquals(await store.count("feedback_submissions", { project_id: project.id }), 1);
  assertEquals(await store.count("reporter_access", { project_id: project.id }), 1);
  assertEquals((await call(submitFeedback, deps, report("missing"))).status, 404);
  assertEquals((await call(submitFeedback, deps, { projectSlug: "acme" })).status, 400);
});

dbTest("owner endpoints require authentication and hide other tenants", async (store) => {
  const owner = await createUser(store);
  const intruder = await createUser(store);
  const project = await createProject(store, owner.id, { slug: "acme" });
  const deps = testDeps(store);
  const submitted = await call(submitFeedback, deps, report("acme"));
  const issue = (await store.find("issues", { project_id: project.id }))[0];

  assertEquals((await call(updateIssueStatus, deps, { issueId: issue.id, status: "planned" })).status, 401);
  assertEquals((await call(updateIssueStatus, deps, { issueId: issue.id, status: "planned" }, { user: intruder.id })).status, 404);
  assertEquals((await call(processFeedback, deps, { submissionId: submitted.body.submissionRef })).status, 401);
  assertEquals((await call(processFeedback, deps, { submissionId: submitted.body.submissionRef }, { user: intruder.id })).status, 404);
  assertEquals((await call(deleteProject, deps, { projectId: project.id, confirmationName: project.name }, { user: intruder.id })).status, 404);
  assertEquals((await call(runMaintenance, deps, { projectId: project.id }, { user: intruder.id })).status >= 400, true);
  assertEquals((await call(getPublicProject, deps, {}, { method: "GET" })).status, 405);
  assertEquals((await store.get("issues", issue.id))!.status, issue.status);
});

dbTest("reporter follow-up reaches the owner and only the owner can mark it read", async (store) => {
  const owner = await createUser(store);
  const intruder = await createUser(store);
  const project = await createProject(store, owner.id, { slug: "acme" });
  const deps = testDeps(store);
  const submitted = await call(submitFeedback, deps, report("acme"));
  const followUp = await call(addFollowUp, deps, { token: submitted.body.trackingToken, idempotencyKey: crypto.randomUUID(), body: "It also fails in Firefox." });
  assertEquals(followUp.status, 200, JSON.stringify(followUp.body));
  const [message] = await store.find("reporter_messages", { project_id: project.id, sender_type: "reporter" });
  assertEquals(message.is_read_by_owner, false);

  const foreign = await call(markRead, deps, { projectId: project.id, messageIds: [message.id] }, { user: intruder.id });
  assertEquals(foreign.status, 404);
  const own = await call(markRead, deps, { projectId: project.id, messageIds: [message.id] }, { user: owner.id });
  assertEquals(own.body.updated, 1);
  assertEquals((await store.get("reporter_messages", message.id))!.is_read_by_owner, true);
});

dbTest("delete-project needs the exact name and removes rows and private files", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id, { name: "Acme", slug: "acme" });
  const deps = testDeps(store);
  await call(submitFeedback, deps, report("acme"));
  await deps.storage.upload(`${project.id}/k/a.png`, new Blob([new Uint8Array([1])]), "image/png");
  await store.insert("feedback_attachments", {
    project_id: project.id, submission_key: crypto.randomUUID(), attachment_key: crypto.randomUUID(), storage_path: `${project.id}/k/a.png`,
    file_name: "a.png", mime_type: "image/png", size_bytes: 1, source: "browse", upload_status: "completed",
  });

  assertEquals((await call(deleteProject, deps, { projectId: project.id, confirmationName: "acme" }, { user: owner.id })).status, 400);
  const deleted = await call(deleteProject, deps, { projectId: project.id, confirmationName: "Acme" }, { user: owner.id });
  assertEquals(deleted.status, 200, JSON.stringify(deleted.body));
  assertEquals(await store.get("projects", project.id), null);
  assertEquals(await store.count("feedback_submissions", { project_id: project.id }), 0);
  assertEquals(await store.count("issues", { project_id: project.id }), 0);
  assertEquals(deps.storage.files.size, 0);
});

dbTest("notification settings validate input and failed deliveries can be retried once", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id, { slug: "acme" });
  const deps = testDeps(store);
  const settings = {
    projectId: project.id, notificationDeliveryEnabled: true, criticalAlertsEnabled: true, ownerReplyAlertsEnabled: true,
    reporterStatusEmailsEnabled: true, dailyDigestEnabled: true, dailyDigestIncludeEmpty: false,
    digestTimezone: "Not/AZone", digestHourLocal: 9,
  };
  assertEquals((await call(updateSettings, deps, settings, { user: owner.id })).status, 400);
  const saved = await call(updateSettings, deps, { ...settings, digestTimezone: "America/New_York" }, { user: owner.id });
  assertEquals(saved.status, 200);
  assertEquals(saved.body.project.digest_timezone, "America/New_York");

  const delivery = await store.insert("notification_deliveries", {
    project_id: project.id, recipient_type: "owner", template_key: "owner_critical_issue",
    dedupe_key: "test:failed", status: "failed", attempt_count: 2,
  });
  const retried = await call(retryNotification, deps, { deliveryId: delivery.id }, { user: owner.id });
  assertEquals(retried.status, 200, JSON.stringify(retried.body));
  assertEquals(retried.body.delivery.status, "pending");
  assertEquals((await call(retryNotification, deps, { deliveryId: delivery.id }, { user: owner.id })).status, 409);
});

dbTest("scheduled endpoints require the cron secret", async (store) => {
  const deps = testDeps(store);
  assertEquals((await call(processQueue, deps, {})).status, 401);
  assertEquals((await call(processQueue, deps, {}, { headers: { "x-cron-secret": "wrong" } })).status, 401);
  assertEquals((await call(processQueue, testDeps(store, { cronSecret: null }), {}, { headers: { "x-cron-secret": "x" } })).status, 503);
  const ok = await call(processQueue, deps, {}, { headers: { "x-cron-secret": "test-cron-secret" } });
  assertEquals(ok.status, 200);
  assertEquals(ok.body.processed, 0);
  const digests = await call(sendDigests, deps, {}, { headers: { "x-cron-secret": "test-cron-secret" } });
  assertEquals(digests.status, 200);
});

dbTest("maintain-demo seeds, verifies and resets the demo fixture idempotently", async (store) => {
  const owner = await createUser(store);
  const other = await createUser(store);
  const project = await createProject(store, owner.id, { name: "TrailVerse Demo", slug: "trailverse-demo" });
  const deps = testDeps(store);
  assertEquals((await call(maintainDemo, deps, { action: "seed", projectId: project.id }, { user: other.id })).status, 403);
  const seeded = await call(maintainDemo, deps, { action: "seed", projectId: project.id }, { user: owner.id });
  assertEquals(seeded.status, 200, JSON.stringify(seeded.body));
  assertEquals(seeded.body.valid, true);
  const again = await call(maintainDemo, deps, { action: "seed", projectId: project.id }, { user: owner.id });
  assertEquals(again.body.counts, { issues: 2, submissions: 4, suggestions: 1 });
  const reset = await call(maintainDemo, deps, { action: "reset", projectId: project.id }, { user: owner.id });
  assertEquals(reset.body.valid, true);
  assertEquals(deps.sent.length, 0);
});
