import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  acquireMaintenanceLease, MAINTENANCE_MIN_INTERVAL_MS, prepareDueDigests, runFreeMaintenance, sanitizeMaintenanceSummary,
} from "./free-maintenance.ts";
import { createProject, createUser, dbTest } from "../_testing/db.ts";

dbTest("maintenance lease acquisition blocks concurrent and recent runs", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const now = new Date();
  const results = await Promise.all([1, 2, 3].map(() => acquireMaintenanceLease(store, project, now)));
  assertEquals(results.filter((r) => r.acquired).length, 1);
  assertEquals(results.find((r) => !r.acquired)?.reason, "already_running");

  await store.update("projects", project.id, { maintenance_lease_expires_at: new Date(now.getTime() - 1).toISOString() });
  const throttled = await acquireMaintenanceLease(store, project, new Date(now.getTime() + 60_000));
  assertEquals(throttled.reason, "recently_run");
  const recovered = await acquireMaintenanceLease(store, project, new Date(now.getTime() + MAINTENANCE_MIN_INTERVAL_MS + 1));
  assertEquals(recovered.acquired, true);
});

dbTest("runFreeMaintenance denies cross-owner project ids", async (store) => {
  const owner = await createUser(store);
  const other = await createUser(store);
  const project = await createProject(store, owner.id);
  const summary = await runFreeMaintenance({
    store, ownerId: other.id, projectId: project.id,
    emailAdapter: { send: () => Promise.reject(new Error("must not send")) },
    notificationIntegrationEnabled: false, appBaseUrl: "https://vensaos.com",
  });
  assertEquals(summary.status, "unauthorized");
});

dbTest("digests are queued once per local date and never marked sent", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id, {
    daily_digest_enabled: true, daily_digest_include_empty: true, digest_timezone: "UTC", digest_hour_local: 0,
  });
  const now = new Date();
  assertEquals((await prepareDueDigests(store, now)).queued, 1);
  assertEquals((await prepareDueDigests(store, now)).duplicate, 1);
  const [delivery] = await store.find("notification_deliveries", { project_id: project.id });
  assertEquals(delivery.status, "pending");
  assertEquals(delivery.sent_at, null);
});

dbTest("owner maintenance run completes and records a sanitized summary", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const summary = await runFreeMaintenance({
    store, ownerId: owner.id, projectId: project.id,
    emailAdapter: { send: () => Promise.reject(new Error("must not send")) },
    notificationIntegrationEnabled: false, appBaseUrl: "https://vensaos.com", requestUrl: "https://vensaos.com",
  });
  assertEquals(summary.status, "ran");
  const refreshed = (await store.get("projects", project.id))!;
  assertEquals(refreshed.maintenance_last_summary.status, "ran");
  assert(refreshed.maintenance_last_success_at);
});

Deno.test("sanitizeMaintenanceSummary strips unknown fields", () => {
  const sanitized = sanitizeMaintenanceSummary({
    status: "ran", processed: 2, sent: 0, failed: 0, skipped: 2, deadLettered: 0, reconciled: 1,
    digestsQueued: 1, digestsSkippedEmpty: 0, digestsDuplicate: 0, projectsChecked: 1, orphanAttachments: 0,
    emailDeliveryDisabled: true, payload: { secret: true },
  } as any);
  assertEquals(sanitized.sent, 0);
  assert(!("payload" in sanitized), "no payload field");
});
