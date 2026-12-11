// Phase 9: team workspaces — invitations, member access (RLS and functions) and owner-only actions.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { asUser, createProject, createSubmission, createUser, dbTest } from "./db.ts";
import { call, testDeps } from "./deps.ts";
import { createIssueForSubmission } from "../_shared/issue-operations.ts";
import type { Store } from "../_shared/db.ts";
import { handler as manageTeam } from "../manage-team/handler.ts";
import { handler as updateIssueStatus } from "../update-issue-status/handler.ts";
import { handler as askVensa } from "../ask-vensa/handler.ts";
import { handler as manageApiKeys } from "../manage-api-keys/handler.ts";
import { handler as deleteProject } from "../delete-project/handler.ts";
import { handler as reviewGrouping } from "../review-grouping/handler.ts";

async function team(store: Store) {
  const owner = await createUser(store);
  const member = await createUser(store);
  const outsider = await createUser(store);
  const project = await createProject(store, owner.id);
  const issue = await createIssueForSubmission(store, await createSubmission(store, project.id));
  const deps = testDeps(store);
  const invite = await call(manageTeam, deps, { action: "invite", projectId: project.id }, { user: owner.id });
  const token = String(invite.body.url).split("#")[1];
  return { owner, member, outsider, project, issue, deps, invite, token };
}

dbTest("an invitation link adds a member once and cannot be reused", async (store) => {
  const { owner, member, outsider, project, deps, invite, token } = await team(store);
  assertEquals(invite.status, 200);
  assert(String(invite.body.url).startsWith("https://vensaos.com/join#"));
  const [stored] = await store.sql`select token_hash from public.project_invitations where id = ${invite.body.invitationId}`;
  assert(stored.token_hash !== token, "only the hash is stored");

  const accepted = await call(manageTeam, deps, { action: "accept", token }, { user: member.id });
  assertEquals(accepted.status, 200);
  assertEquals(accepted.body.projectId, project.id);
  const again = await call(manageTeam, deps, { action: "accept", token }, { user: member.id });
  assertEquals(again.body.idempotent, true);
  const reused = await call(manageTeam, deps, { action: "accept", token }, { user: outsider.id });
  assertEquals(reused.status, 404);
  const ownerAccept = await call(manageTeam, deps, { action: "accept", token: (await call(manageTeam, deps, { action: "invite", projectId: project.id }, { user: owner.id })).body.url.split("#")[1] }, { user: owner.id });
  assertEquals(ownerAccept.status, 409);

  const list = await call(manageTeam, deps, { action: "list", projectId: project.id }, { user: member.id });
  assertEquals(list.body.isOwner, false);
  assertEquals(list.body.members.map((m: { userId: string }) => m.userId), [member.id]);
  assertEquals(list.body.invitations, [], "members do not see invitations");
  assertEquals((await call(manageTeam, deps, { action: "list", projectId: project.id }, { user: outsider.id })).status, 404);
});

dbTest("revoked and expired invitations are refused", async (store) => {
  const { owner, member, deps, invite, token } = await team(store);
  assertEquals((await call(manageTeam, deps, { action: "revoke_invite", invitationId: invite.body.invitationId }, { user: member.id })).status, 404);
  assertEquals((await call(manageTeam, deps, { action: "revoke_invite", invitationId: invite.body.invitationId }, { user: owner.id })).status, 200);
  assertEquals((await call(manageTeam, deps, { action: "accept", token }, { user: member.id })).status, 404);

  const second = await call(manageTeam, deps, { action: "invite", projectId: invite.body.projectId ?? (await store.get("project_invitations", invite.body.invitationId))!.project_id }, { user: owner.id });
  await store.sql`update public.project_invitations set expires_at = now() - interval '1 minute' where id = ${second.body.invitationId}`;
  assertEquals((await call(manageTeam, deps, { action: "accept", token: second.body.url.split("#")[1] }, { user: member.id })).status, 404);
});

dbTest("members read project data through RLS and triage through functions; outsiders cannot", async (store) => {
  const { owner, member, outsider, project, issue, deps, token } = await team(store);
  await call(manageTeam, deps, { action: "accept", token }, { user: member.id });

  const seen = await asUser(store, member.id, (sql) => sql`select id from public.issues`);
  assertEquals(seen.map((row) => row.id), [issue.id]);
  const projects = await asUser(store, member.id, (sql) => sql`select id from public.projects`);
  assertEquals(projects.length, 1);
  const outsiderSees = await asUser(store, outsider.id, (sql) => sql`select id from public.issues`);
  assertEquals(outsiderSees.length, 0);
  const deliveries = await asUser(store, member.id, (sql) => sql`select id from public.notification_deliveries`);
  assertEquals(deliveries.length, 0, "owner notifications stay owner-only");

  const triage = await call(updateIssueStatus, deps, { issueId: issue.id, status: "open" }, { user: member.id });
  assertEquals(triage.status, 200);
  const corrected = await call(reviewGrouping, deps, { action: "correct_classification", issueId: issue.id, severity: "high" }, { user: member.id });
  assertEquals(corrected.status, 200);
  assertEquals((await call(askVensa, deps, { projectId: project.id, question: "What is broken?" }, { user: member.id })).status, 200);
  assertEquals((await call(updateIssueStatus, deps, { issueId: issue.id, status: "planned" }, { user: outsider.id })).status, 404);

  // Owner-only actions stay with the owner.
  assertEquals((await call(manageApiKeys, deps, { action: "create", projectId: project.id, name: "x" }, { user: member.id })).status, 404);
  assertEquals((await call(manageTeam, deps, { action: "invite", projectId: project.id }, { user: member.id })).status, 404);
  assertEquals((await call(deleteProject, deps, { projectId: project.id, confirmationName: project.name }, { user: member.id })).status, 404);
  await assertRejectsUpdate(store, member.id, project.id);

  // Removing a member revokes access immediately; members can also leave.
  assertEquals((await call(manageTeam, deps, { action: "remove_member", projectId: project.id, userId: member.id }, { user: owner.id })).status, 200);
  assertEquals((await call(updateIssueStatus, deps, { issueId: issue.id, status: "planned" }, { user: member.id })).status, 404);
  assertEquals((await asUser(store, member.id, (sql) => sql`select id from public.issues`)).length, 0);
});

dbTest("a member can leave a project", async (store) => {
  const { member, project, deps, token } = await team(store);
  await call(manageTeam, deps, { action: "accept", token }, { user: member.id });
  assertEquals((await call(manageTeam, deps, { action: "leave", projectId: project.id }, { user: member.id })).status, 200);
  assertEquals(await store.count("project_members", { project_id: project.id }), 0);
});

async function assertRejectsUpdate(store: Store, userId: string, projectId: string) {
  const updated = await asUser(store, userId, (sql) => sql`update public.projects set name = 'Hijacked' where id = ${projectId} returning id`);
  assertEquals(updated.length, 0, "members cannot change project settings");
}
