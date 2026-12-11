// Team workspaces: the owner invites members with single-use links, lists and removes them;
// members can leave. Accepting an invitation needs only a signed-in account.
import { z } from "../_shared/deps.ts";
import { generateTrackingToken, sha256Hex } from "../_shared/crypto.ts";
import { HttpError, json, parseJson, requireOwnedProject, requireProjectAccess, requireUser, type Handler } from "../_shared/runtime.ts";
import type { Row } from "../_shared/db.ts";

export const MAX_MEMBERS = 20;
export const MAX_PENDING_INVITATIONS = 10;
const INVITATION_DAYS = 7;

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list"), projectId: z.string().uuid() }),
  z.object({ action: z.literal("invite"), projectId: z.string().uuid() }),
  z.object({ action: z.literal("revoke_invite"), invitationId: z.string().uuid() }),
  z.object({ action: z.literal("remove_member"), projectId: z.string().uuid(), userId: z.string().uuid() }),
  z.object({ action: z.literal("leave"), projectId: z.string().uuid() }),
  z.object({ action: z.literal("accept"), token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
]);

export const handler: Handler = async (req, deps) => {
  const user = await requireUser(req, deps);
  const input = await parseJson(req, schema, "Invalid team request");
  const { store } = deps;

  if (input.action === "list") {
    const project = await requireProjectAccess(store, user, input.projectId);
    const isOwner = project.owner_id === user;
    const [owner] = await store.sql`select email from auth.users where id = ${project.owner_id}`;
    const members = await store.sql`
      select m.user_id, m.created_at, u.email from public.project_members m
      join auth.users u on u.id = m.user_id where m.project_id = ${project.id} order by m.created_at` as Row[];
    const invitations = isOwner ? await store.sql`
      select id, created_at, expires_at from public.project_invitations
      where project_id = ${project.id} and accepted_at is null and revoked_at is null and expires_at > now()
      order by created_at desc` as Row[] : [];
    return json({
      success: true, isOwner, ownerEmail: owner?.email ?? null,
      members: members.map((m) => ({ userId: m.user_id, email: m.email, joinedAt: m.created_at })),
      invitations: invitations.map((i) => ({ id: i.id, createdAt: i.created_at, expiresAt: i.expires_at })),
    });
  }

  if (input.action === "invite") {
    const project = await requireOwnedProject(store, user, input.projectId);
    if (await store.count("project_members", { project_id: project.id }) >= MAX_MEMBERS) {
      throw new HttpError(409, `A project can have up to ${MAX_MEMBERS} members`);
    }
    const [pending] = await store.sql`select count(*)::int as count from public.project_invitations
      where project_id = ${project.id} and accepted_at is null and revoked_at is null and expires_at > now()`;
    if (pending.count >= MAX_PENDING_INVITATIONS) throw new HttpError(409, "Revoke an unused invitation before creating another");
    const token = generateTrackingToken();
    const expiresAt = new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const invitation = await store.insert("project_invitations", {
      project_id: project.id, token_hash: await sha256Hex(token), created_by: user, expires_at: expiresAt,
    });
    return json({ success: true, invitationId: invitation.id, url: `${deps.config.appBaseUrl}/join#${token}`, expiresAt });
  }

  if (input.action === "revoke_invite") {
    const [row] = await store.sql`update public.project_invitations set revoked_at = now()
      where id = ${input.invitationId} and owner_id = ${user} and accepted_at is null and revoked_at is null returning id`;
    if (!row) throw new HttpError(404, "Invitation not found");
    return json({ success: true });
  }

  if (input.action === "remove_member") {
    const project = await requireOwnedProject(store, user, input.projectId);
    const rows = await store.sql`delete from public.project_members where project_id = ${project.id} and user_id = ${input.userId} returning user_id`;
    if (!rows.length) throw new HttpError(404, "Member not found");
    return json({ success: true });
  }

  if (input.action === "leave") {
    const rows = await store.sql`delete from public.project_members where project_id = ${input.projectId} and user_id = ${user} returning user_id`;
    if (!rows.length) throw new HttpError(404, "Project not found");
    return json({ success: true });
  }

  // accept
  const result = await store.transaction(async (tx) => {
    const [invitation] = await tx.sql`select * from public.project_invitations where token_hash = ${await sha256Hex(input.token)} for update`;
    if (!invitation || invitation.revoked_at || new Date(invitation.expires_at) <= new Date()) {
      throw new HttpError(404, "This invitation is invalid or has expired");
    }
    const project = (await tx.get("projects", invitation.project_id))!;
    if (project.owner_id === user) throw new HttpError(409, "You already own this project");
    const existing = await tx.first("project_members", { project_id: project.id, user_id: user });
    if (invitation.accepted_at) {
      if (existing) return { project, idempotent: true };
      throw new HttpError(404, "This invitation has already been used");
    }
    if (!existing) {
      if (await tx.count("project_members", { project_id: project.id }) >= MAX_MEMBERS) {
        throw new HttpError(409, "This project's team is full");
      }
      await tx.insert("project_members", { project_id: project.id, user_id: user, invited_by: invitation.created_by });
    }
    await tx.update("project_invitations", invitation.id, { accepted_by: user, accepted_at: new Date().toISOString() });
    return { project, idempotent: !!existing };
  });
  return json({ success: true, idempotent: result.idempotent, projectId: result.project.id, projectName: result.project.name });
};
