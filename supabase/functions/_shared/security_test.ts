// Row-level security, column grants and integrity constraints, exercised as real browser roles.
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { createIssueForSubmission } from "./issue-operations.ts";
import { asUser, createProject, createSubmission, createUser, dbTest } from "../_testing/db.ts";

const TABLES = [
  "projects", "feedback_submissions", "issues", "issue_reports", "duplicate_suggestions", "activity_events",
  "reporter_messages", "notification_deliveries",
];

async function twoTenants(store: Parameters<Parameters<typeof dbTest>[1]>[0]) {
  const a = await createUser(store);
  const b = await createUser(store);
  const projectA = await createProject(store, a.id);
  const projectB = await createProject(store, b.id);
  const submissionA = await createSubmission(store, projectA.id);
  await createIssueForSubmission(store, submissionA);
  await createIssueForSubmission(store, await createSubmission(store, projectB.id));
  return { a, b, projectA, projectB, submissionA };
}

dbTest("owners see only their own rows in every table", async (store) => {
  const { a, b } = await twoTenants(store);
  for (const table of TABLES) {
    const rows = await asUser(store, a.id, (sql) => sql`select owner_id from ${sql("public." + table)}`.catch(() =>
      sql.unsafe(`select owner_id from public.${table}`)));
    assert(rows.every((row: any) => row.owner_id === a.id), `${table} leaks another tenant`);
  }
  const bIssues = await asUser(store, b.id, (sql) => sql`select count(*)::int as n from public.issues`);
  assertEquals(bIssues[0].n, 1);
});

dbTest("anonymous users read nothing and write nothing", async (store) => {
  const { projectA } = await twoTenants(store);
  await assertRejects(() => asUser(store, null, (sql) => sql`select * from public.projects`));
  await assertRejects(() => asUser(store, null, (sql) => sql`insert into public.feedback_submissions (project_id, owner_id, submission_key, type, description)
    values (${projectA.id}, ${projectA.owner_id}, 'x', 'bug', 'spam')`));
});

dbTest("owners cannot write tenant data directly or change protected project columns", async (store) => {
  const { a, b, projectA, projectB } = await twoTenants(store);
  await assertRejects(() => asUser(store, a.id, (sql) => sql`update public.issues set status = 'resolved'`));
  await assertRejects(() => asUser(store, a.id, (sql) => sql`delete from public.activity_events`));
  await assertRejects(() => asUser(store, a.id, (sql) => sql`update public.projects set notification_delivery_enabled = true where id = ${projectA.id}`));
  await assertRejects(() => asUser(store, a.id, (sql) => sql`update public.projects set owner_id = ${b.id} where id = ${projectA.id}`));
  const hijack = await asUser(store, a.id, (sql) => sql`update public.projects set name = 'pwned' where id = ${projectB.id} returning id`);
  assertEquals(hijack.length, 0);
  const own = await asUser(store, a.id, (sql) => sql`update public.projects set name = 'Renamed' where id = ${projectA.id} returning name`);
  assertEquals(own[0].name, "Renamed");
});

dbTest("owners cannot create projects for someone else", async (store) => {
  const a = await createUser(store);
  const b = await createUser(store);
  await assertRejects(() => asUser(store, a.id, (sql) => sql`insert into public.projects (name, slug, owner_id) values ('X', 'x-slug', ${b.id})`));
  const created = await asUser(store, a.id, (sql) => sql`insert into public.projects (name, slug) values ('Mine', 'mine-slug') returning owner_id`);
  assertEquals(created[0].owner_id, a.id);
});

dbTest("private storage paths and reporter tokens are never readable by browsers", async (store) => {
  const { a, projectA, submissionA } = await twoTenants(store);
  await store.insert("feedback_attachments", {
    project_id: projectA.id, submission_id: submissionA.id, submission_key: submissionA.submission_key, attachment_key: "k1",
    storage_path: `${projectA.id}/secret.png`, file_name: "s.png", mime_type: "image/png", size_bytes: 10, source: "browse", upload_status: "completed",
  });
  await assertRejects(() => asUser(store, a.id, (sql) => sql`select storage_path from public.feedback_attachments`));
  const visible = await asUser(store, a.id, (sql) => sql`select id, file_name from public.feedback_attachments`);
  assertEquals(visible.length, 1);
  await assertRejects(() => asUser(store, a.id, (sql) => sql`select token_hash from public.reporter_access`));
});

dbTest("original report text and activity history are immutable", async (store) => {
  const { submissionA } = await twoTenants(store);
  await assertRejects(() => store.update("feedback_submissions", submissionA.id, { description: "rewritten" }));
  const [event] = await store.find("activity_events", {}, { limit: 1 });
  await assertRejects(() => store.update("activity_events", event.id, { internal_message: "edited" }));
});

dbTest("owner_id always follows the project and cannot be spoofed by functions", async (store) => {
  const { a, b, projectA } = await twoTenants(store);
  const row = await store.insert("feedback_submissions", {
    project_id: projectA.id, owner_id: b.id, submission_key: "spoof", type: "bug", description: "x",
  });
  assertEquals(row.owner_id, a.id);
});

dbTest("submission keys are unique per project", async (store) => {
  const { projectA, submissionA } = await twoTenants(store);
  await assertRejects(() => createSubmission(store, projectA.id, { submission_key: submissionA.submission_key }));
});
