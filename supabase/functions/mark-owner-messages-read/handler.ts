import { z } from "../_shared/deps.ts";
import { json, parseJson, requireProjectAccess, requireUser, type Handler } from "../_shared/runtime.ts";

const schema = z.object({ projectId: z.string().uuid(), messageIds: z.array(z.string().uuid()).min(1).max(100) });

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const input = await parseJson(req, schema, "Invalid read request");
  const project = await requireProjectAccess(deps.store, owner, input.projectId, "Project not found or access denied");
  const ids = [...new Set(input.messageIds)];
  // Scoped to the accessible project, so foreign message ids are silently ignored.
  const rows = await deps.store.sql`update public.reporter_messages set is_read_by_owner = true
    where id in ${deps.store.sql(ids)} and project_id = ${project.id} and not is_read_by_owner returning id`;
  return json({ success: true, updated: rows.length });
};
