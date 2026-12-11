import { assert, assertEquals, assertMatch } from "jsr:@std/assert@1";
import { dispatchNotificationDelivery, type EmailAdapter } from "./notification-dispatch.ts";
import { enqueueNotification } from "./notifications.ts";
import { reconcileRecentNotifications } from "./notification-reconciliation.ts";
import { createIssueForSubmission } from "./issue-operations.ts";
import type { Row, Store } from "./db.ts";
import { createProject, createSubmission, createUser, dbTest } from "../_testing/db.ts";

async function seed(store: Store, project: Row = {}, delivery: Row = {}) {
  const owner = await createUser(store, "owner@example.com");
  const p = await createProject(store, owner.id, {
    notification_delivery_enabled: true, critical_alerts_enabled: true, reporter_status_emails_enabled: true, ...project,
  });
  const submission = await createSubmission(store, p.id, { reporter_email: "reporter@example.com", reporter_email_updates_enabled: true });
  const issue = await createIssueForSubmission(store, submission);
  const d = await store.insert("notification_deliveries", {
    project_id: p.id, issue_id: issue.id, submission_id: submission.id, recipient_type: "reporter",
    template_key: "reporter_issue_resolved", dedupe_key: `test:${crypto.randomUUID()}`, payload: { productName: "Test" }, ...delivery,
  });
  return { owner, project: p, submission, issue, delivery: d };
}

const options = (emailAdapter: EmailAdapter, now?: Date) => ({ now, appBaseUrl: "https://vensaos.com", runtimeDeliveryEnabled: true, emailAdapter });

dbTest("disabled delivery and missing recipients skip without calling email", async (store) => {
  const { delivery } = await seed(store, { notification_delivery_enabled: false });
  let sent = 0;
  const result = await dispatchNotificationDelivery(store, delivery.id, options({ send: () => { sent++; return Promise.resolve({}); } }));
  assertEquals(result.status, "skipped");
  assertEquals(result.last_error_code, "delivery_disabled");
  assertEquals(sent, 0);
});

dbTest("runtime gate off skips even when the project enables delivery", async (store) => {
  const { delivery } = await seed(store);
  const result = await dispatchNotificationDelivery(store, delivery.id, {
    appBaseUrl: "https://vensaos.com", runtimeDeliveryEnabled: false, emailAdapter: { send: () => Promise.reject(new Error("must not send")) },
  });
  assertEquals(result.last_error_code, "runtime_delivery_disabled");
});

dbTest("successful reporter send stores only a token hash and marks sent", async (store) => {
  const { delivery } = await seed(store);
  let outgoing = ""; let to = "";
  const result = await dispatchNotificationDelivery(store, delivery.id, options({ send: (input) => { outgoing = input.body; to = input.to; return Promise.resolve({ id: "provider-1" }); } }));
  assertEquals(result.status, "sent");
  assertEquals(result.provider_message_id, "provider-1");
  assertEquals(to, "reporter@example.com");
  const grants = await store.find("reporter_access", { notification_delivery_id: delivery.id });
  assertEquals(grants.length, 1);
  assertMatch(grants[0].token_hash, /^[a-f0-9]{64}$/);
  assert(outgoing.includes("https://vensaos.com/track/"));
});

dbTest("owner alerts resolve the owner address from auth users and link the workspace", async (store) => {
  const { delivery, issue } = await seed(store, {}, { recipient_type: "owner", submission_id: null, template_key: "owner_critical_issue" });
  let body = ""; let to = "";
  await dispatchNotificationDelivery(store, delivery.id, options({ send: (input) => { body = input.body; to = input.to; return Promise.resolve({}); } }));
  assertEquals(to, "owner@example.com");
  assert(body.includes(`https://vensaos.com/app/issues/${issue.id}`));
});

dbTest("failed sends revoke grants and follow retry then dead-letter", async (store) => {
  const { delivery } = await seed(store);
  const adapter = { send: () => Promise.reject(new Error("provider failed for reporter@example.com token=secret")) };
  let now = new Date(Date.now());
  for (let attempt = 1; attempt <= 4; attempt++) {
    await dispatchNotificationDelivery(store, delivery.id, options(adapter, now));
    now = new Date(now.getTime() + 2 * 60 * 60_000);
  }
  const final = (await store.get("notification_deliveries", delivery.id))!;
  assertEquals(final.status, "dead_letter");
  assertEquals(final.attempt_count, 4);
  const grants = await store.find("reporter_access", { notification_delivery_id: delivery.id });
  assertEquals(grants.length, 4);
  assert(grants.every((grant) => !!grant.revoked_at));
  assert(!final.last_error_message.includes("reporter@example.com"));
  assert(!final.last_error_message.includes("secret"));
});

dbTest("concurrent dispatchers send a delivery only once", async (store) => {
  const { delivery } = await seed(store);
  let sent = 0;
  const adapter = { send: async () => { sent++; await new Promise((r) => setTimeout(r, 30)); return { id: "x" }; } };
  await Promise.all([1, 2, 3].map(() => dispatchNotificationDelivery(store, delivery.id, options(adapter))));
  assertEquals(sent, 1);
});

dbTest("enqueue is deduplicated by the database constraint, even concurrently", async (store) => {
  const { project, issue } = await seed(store);
  const input = { project, templateKey: "owner_critical_issue" as const, recipientType: "owner" as const, dedupeKey: "critical:x:1", issue };
  const results = await Promise.all([1, 2, 3, 4].map(() => enqueueNotification(store, input)));
  assertEquals(new Set(results.map((row) => row?.id)).size, 1);
  assertEquals(results.filter((row) => row?.created).length, 1);
  assertEquals(await store.count("notification_deliveries", { dedupe_key: "critical:x:1" }), 1);
  assertEquals(await store.count("activity_events", { event_type: "notification_queued" }), 1);
});

dbTest("reconciliation creates one missing reporter-reply delivery and stays idempotent", async (store) => {
  const { project, issue, submission, owner } = await seed(store, { owner_reply_alerts_enabled: true });
  const message = await store.insert("reporter_messages", {
    project_id: project.id, submission_id: submission.id, issue_id: issue.id, sender_type: "reporter",
    message_type: "reporter_follow_up", body: "It still fails", visibility: "public",
  });
  await store.insert("activity_events", {
    project_id: project.id, issue_id: issue.id, submission_id: submission.id, event_type: "reporter_follow_up", actor_type: "reporter",
  });
  const now = new Date();
  assertEquals(await reconcileRecentNotifications(store, now), 1);
  assertEquals(await reconcileRecentNotifications(store, now), 0);
  const rows = await store.find("notification_deliveries", { template_key: "owner_reporter_reply" });
  assertEquals(rows.length, 1);
  assertEquals(rows[0].dedupe_key, `reporter_reply:${message.id}:${owner.id}`);
});
