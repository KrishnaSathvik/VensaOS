// Phase 7: engineering briefs, GitHub issues (stubbed HTTP), API keys and the ingestion API.
import { assert, assertEquals, assertMatch, assertRejects } from "jsr:@std/assert@1";
import { dbTest, createProject, createUser } from "./db.ts";
import { call, TEST_INTEGRATION_KEY, testDeps } from "./deps.ts";
import { decryptSecret, encryptSecret } from "../_shared/secret-box.ts";
import { handler as submitFeedback } from "../submit-feedback/handler.ts";
import { handler as generateBriefHandler } from "../generate-engineering-brief/handler.ts";
import { handler as manageIntegration } from "../manage-integration/handler.ts";
import { handler as createGithubIssue } from "../create-github-issue/handler.ts";
import { handler as manageApiKeys } from "../manage-api-keys/handler.ts";
import { handler as ingestFeedback } from "../ingest-feedback/handler.ts";

const TOKEN = "github_pat_" + "x".repeat(30);

function report(slug: string, extra: Record<string, unknown> = {}) {
  return {
    projectSlug: slug, submissionKey: crypto.randomUUID(), type: "bug",
    description: "The CSV export button does nothing when I click it on the reports page.",
    reproductionSteps: "Open Reports, click Export CSV", expectedBehavior: "A CSV file downloads",
    pageUrl: "https://app.example.com/reports?token=secret", reporterEmail: "private@example.com", emailUpdatesEnabled: true, ...extra,
  };
}

/** Fake GitHub API that records requests. */
function fakeGitHub(calls: Array<{ url: string; init?: RequestInit }>) {
  return (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith("/repos/acme/app") && !init?.method) {
      return Promise.resolve(Response.json({ full_name: "acme/app", html_url: "https://github.com/acme/app", has_issues: true }));
    }
    if (url.endsWith("/repos/acme/app/issues") && init?.method === "POST") {
      return Promise.resolve(Response.json({ number: 42, html_url: "https://github.com/acme/app/issues/42" }, { status: 201 }));
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
}

Deno.test("secret box round-trips and rejects a wrong key", async () => {
  const sealed = await encryptSecret("hello", TEST_INTEGRATION_KEY);
  assertMatch(sealed, /^v1\./);
  assertEquals(await decryptSecret(sealed, TEST_INTEGRATION_KEY), "hello");
  const otherKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
  await assertRejects(() => decryptSecret(sealed, otherKey));
});

dbTest("engineering brief summarises reports without personal data", async (store) => {
  const owner = await createUser(store);
  await createProject(store, owner.id, { slug: "brief" });
  const deps = testDeps(store);
  await call(submitFeedback, deps, report("brief"));
  const [issue] = await store.find("issues", { owner_id: owner.id });
  assertEquals((await call(generateBriefHandler, deps, { issueId: issue.id }, { user: crypto.randomUUID() })).status, 404);
  const result = await call(generateBriefHandler, deps, { issueId: issue.id }, { user: owner.id });
  assertEquals(result.status, 200, JSON.stringify(result.body));
  assertEquals(result.body.mode, "template");
  const brief: string = result.body.brief;
  assert(brief.includes("## Steps to reproduce") && brief.includes("Open Reports, click Export CSV"));
  assert(brief.includes("/reports"), "page path is included");
  assert(!brief.includes("private@example.com") && !brief.includes("token=secret"), "no reporter identity or query secrets");
  assertEquals((await store.get("issues", issue.id))!.engineering_brief, brief);
});

dbTest("GitHub: connect verifies the repo, stores a sealed token, and creates one issue", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id, { slug: "gh" });
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const deps = testDeps(store, { fetch: fakeGitHub(calls) });
  await call(submitFeedback, deps, report("gh"));
  const [issue] = await store.find("issues", { project_id: project.id });

  assertEquals((await call(createGithubIssue, deps, { issueId: issue.id }, { user: owner.id })).status, 409, "needs a connection first");
  const bad = await call(manageIntegration, deps, { action: "connect", projectId: project.id, provider: "github", repository: "acme/missing", token: TOKEN }, { user: owner.id });
  assertEquals(bad.status, 400);
  const connected = await call(manageIntegration, deps, { action: "connect", projectId: project.id, provider: "github", repository: "acme/app", token: TOKEN }, { user: owner.id });
  assertEquals(connected.status, 200, JSON.stringify(connected.body));
  const [stored] = await store.find("project_integrations", { project_id: project.id });
  assert(!stored.secret_ciphertext.includes(TOKEN), "token is encrypted at rest");
  assertEquals(stored.owner_id, owner.id);

  const created = await call(createGithubIssue, deps, { issueId: issue.id }, { user: owner.id });
  assertEquals(created.status, 200, JSON.stringify(created.body));
  assertEquals(created.body.url, "https://github.com/acme/app/issues/42");
  const post = calls.find((c) => c.init?.method === "POST")!;
  assertEquals(new Headers(post.init!.headers).get("authorization"), `Bearer ${TOKEN}`);
  const body = JSON.parse(String(post.init!.body));
  assert(body.title.startsWith(`[${issue.public_code}]`));
  assert(body.body.includes("## Steps to reproduce"));

  const again = await call(createGithubIssue, deps, { issueId: issue.id }, { user: owner.id });
  assertEquals(again.body.idempotent, true);
  assertEquals(calls.filter((c) => c.init?.method === "POST").length, 1);

  const stranger = await createUser(store);
  assertEquals((await call(manageIntegration, deps, { action: "disconnect", projectId: project.id, provider: "github" }, { user: stranger.id })).status, 404);
  assertEquals((await call(manageIntegration, deps, { action: "disconnect", projectId: project.id, provider: "github" }, { user: owner.id })).status, 200);
  assertEquals(await store.count("project_integrations", { project_id: project.id }), 0);
});

dbTest("integrations are refused when the encryption key is not configured", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const deps = testDeps(store, { integrationKey: null });
  const result = await call(manageIntegration, deps, { action: "connect", projectId: project.id, provider: "github", repository: "acme/app", token: TOKEN }, { user: owner.id });
  assertEquals(result.status, 503);
});

dbTest("API keys: created once, hashed at rest, used for ingestion, and revocable", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id, { slug: "api" });
  const deps = testDeps(store);
  const created = await call(manageApiKeys, deps, { action: "create", projectId: project.id, name: "Backend" }, { user: owner.id });
  assertEquals(created.status, 200, JSON.stringify(created.body));
  const key: string = created.body.key;
  assertMatch(key, /^vsk_[A-Za-z0-9]{46}$/);
  const [row] = await store.find("project_api_keys", { project_id: project.id });
  assert(!JSON.stringify(row).includes(key.slice(10)), "only a hash is stored");

  const payload = { submissionKey: crypto.randomUUID(), type: "bug", description: "Webhook retries fail with a timeout after deploy." };
  assertEquals((await call(ingestFeedback, deps, payload)).status, 401);
  const ingested = await call(ingestFeedback, deps, payload, { headers: { "x-vensa-key": key } });
  assertEquals(ingested.status, 200, JSON.stringify(ingested.body));
  assert(ingested.body.publicCode);
  const [submission] = await store.find("feedback_submissions", { project_id: project.id });
  assertEquals(submission.intake_channel, "api");
  const retry = await call(ingestFeedback, deps, payload, { headers: { "x-vensa-key": key } });
  assertEquals(retry.body.duplicate, true, "submissionKey makes ingestion idempotent");
  assertEquals((await call(ingestFeedback, deps, { ...payload, projectSlug: "other" }, { headers: { "x-vensa-key": key } })).status, 400, "unknown fields are rejected");

  const stranger = await createUser(store);
  assertEquals((await call(manageApiKeys, deps, { action: "revoke", keyId: created.body.keyId }, { user: stranger.id })).status, 404);
  assertEquals((await call(manageApiKeys, deps, { action: "revoke", keyId: created.body.keyId }, { user: owner.id })).status, 200);
  const revoked = await call(ingestFeedback, deps, { ...payload, submissionKey: crypto.randomUUID() }, { headers: { "x-vensa-key": key } });
  assertEquals(revoked.status, 401);
});

dbTest("widget reports are tagged with their channel", async (store) => {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id, { slug: "widget" });
  const result = await call(submitFeedback, testDeps(store), report("widget", { channel: "widget" }));
  assertEquals(result.status, 200);
  const [submission] = await store.find("feedback_submissions", { project_id: project.id });
  assertEquals(submission.intake_channel, "widget");
});
