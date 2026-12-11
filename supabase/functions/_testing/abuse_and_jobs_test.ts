// Phase 3: rate limits, scheduled-job invoker and the pending-feedback sweeper.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { dbTest, createProject, createUser } from "./db.ts";
import { call, testDeps } from "./deps.ts";
import { RATE_LIMITS } from "../_shared/abuse.ts";
import { handler as submitFeedback } from "../submit-feedback/handler.ts";
import { handler as accessTracking } from "../access-tracking-page/handler.ts";
import { handler as processPending } from "../process-pending-feedback/handler.ts";

const report = (slug: string) => ({
  projectSlug: slug, submissionKey: crypto.randomUUID(), type: "bug",
  description: "The CSV export button does nothing when I click it on the reports page.",
});

dbTest("submit-feedback is rate limited per client with Retry-After", async (store) => {
  const owner = await createUser(store);
  await createProject(store, owner.id, { slug: "limits" });
  const deps = testDeps(store);
  const headers = { "x-test-client": "198.51.100.7" };
  for (let i = 0; i < RATE_LIMITS.submitPerClient.limit; i++) {
    const ok = await call(submitFeedback, deps, report("limits"), { headers });
    assertEquals(ok.status, 200, JSON.stringify(ok.body));
  }
  const blocked = await call(submitFeedback, deps, report("limits"), { headers });
  assertEquals(blocked.status, 429);
  assert(Number(blocked.headers?.get("Retry-After")) > 0, "Retry-After header is set");
  const other = await call(submitFeedback, deps, report("limits"), { headers: { "x-test-client": "198.51.100.8" } });
  assertEquals(other.status, 200, "other clients are unaffected");
});

dbTest("tracking lookups are rate limited per client", async (store) => {
  const deps = testDeps(store);
  const headers = { "x-test-client": "203.0.113.9" };
  let last = 0;
  for (let i = 0; i <= RATE_LIMITS.trackingPerClient.limit; i++) {
    last = (await call(accessTracking, deps, { token: "not-a-real-token-value-000000000000" }, { headers })).status;
  }
  assertEquals(last, 429);
});

dbTest("consume_rate_limit counts hits inside one window", async (store) => {
  const rows = [];
  for (let i = 0; i < 3; i++) {
    rows.push((await store.sql`select * from public.consume_rate_limit('test:key', 2, 60)`)[0]);
  }
  assertEquals(rows.map((r) => r.allowed), [true, true, false]);
  assertEquals(rows[2].hits, 3);
  assert(rows[2].retry_after_seconds > 0 && rows[2].retry_after_seconds <= 60);
});

dbTest("invoke_scheduled_function needs Vault secrets and sends the cron header", async (store) => {
  await store.sql`delete from vault.decrypted_secrets`;
  await store.sql`delete from net.recorded_requests`;
  const [none] = await store.sql`select private.invoke_scheduled_function('send-daily-digests') as id`;
  assertEquals(none.id, null);
  try {
    await store.sql`insert into vault.decrypted_secrets (name, decrypted_secret) values
      ('vensaos_project_url', 'https://example.supabase.co'), ('vensaos_cron_secret', 'cron-123')`;
    const [sent] = await store.sql`select private.invoke_scheduled_function('send-daily-digests') as id`;
    assert(sent.id !== null);
    const [request] = await store.sql`select * from net.recorded_requests`;
    assertEquals(request.url, "https://example.supabase.co/functions/v1/send-daily-digests");
    assertEquals(request.headers["x-cron-secret"], "cron-123");
    let rejected = false;
    try { await store.sql`select private.invoke_scheduled_function('../auth/v1/admin')`; } catch { rejected = true; }
    assert(rejected, "function names are validated");
  } finally {
    await store.sql`delete from vault.decrypted_secrets`;
    await store.sql`delete from net.recorded_requests`;
  }
});

dbTest("process-pending-feedback requires the cron secret and finishes stalled reports", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id, { slug: "sweeper" });
  const deps = testDeps(store);
  assertEquals((await call(processPending, deps, {})).status, 401);

  const submitted = await call(submitFeedback, deps, report("sweeper"));
  assertEquals(submitted.status, 200);
  // Simulate a report whose inline processing never ran.
  await store.sql`update public.feedback_submissions set processing_status = 'pending', processing_attempts = 0,
    created_at = now() - interval '10 minutes' where project_id = ${project.id}`;
  await store.sql`delete from public.issues where project_id = ${project.id}`;

  const swept = await call(processPending, deps, {}, { headers: { "x-cron-secret": "test-cron-secret" } });
  assertEquals(swept.status, 200, JSON.stringify(swept.body));
  assertEquals(swept.body.checked, 1);
  assertEquals(swept.body.completed, 1);
  const [row] = await store.find("feedback_submissions", { project_id: project.id });
  assertEquals(row.processing_status, "completed");

  await store.sql`update public.issue_search set embedding = null, embedding_model = null where project_id = ${project.id}`;
  const backfill = await call(processPending, deps, {}, { headers: { "x-cron-secret": "test-cron-secret" } });
  assertEquals(backfill.body.embedded, 1);
});
