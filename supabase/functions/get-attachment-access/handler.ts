import { z } from "../_shared/deps.ts";
import { ownerCanAccessAttachment, SIGNED_URL_TTL_SECONDS } from "../_shared/attachment-security.ts";
import { canAccessProject, fail, json, parseJson, requireUser, type Handler } from "../_shared/runtime.ts";

const schema = z.object({ attachmentId: z.string().uuid() });

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const { attachmentId } = await parseJson(req, schema);
  const attachment = await deps.store.get("feedback_attachments", attachmentId);
  const project = attachment ? await deps.store.get("projects", attachment.project_id) : null;
  const allowed = !!attachment?.storage_path && !!project &&
    ownerCanAccessAttachment(project.owner_id, attachment as any, project) &&
    await canAccessProject(deps.store, owner, project.id);
  if (!allowed) return fail("Attachment unavailable", 404);
  const signedUrl = await deps.storage.signedUrl(attachment.storage_path, SIGNED_URL_TTL_SECONDS);
  return json({ signedUrl, expiresAt: new Date(Date.now() + SIGNED_URL_TTL_SECONDS * 1000).toISOString() });
};
