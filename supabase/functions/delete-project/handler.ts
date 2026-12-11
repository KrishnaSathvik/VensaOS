import { z } from "../_shared/deps.ts";
import { projectDeleteConfirmationMatches } from "../_shared/project-delete.ts";
import { fail, json, parseJson, requireOwnedProject, requireUser, type Handler } from "../_shared/runtime.ts";
import type { Row } from "../_shared/db.ts";

const schema = z.object({ projectId: z.string().uuid(), confirmationName: z.string().min(1).max(80) });

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const input = await parseJson(req, schema, "Invalid delete request");
  const project = await requireOwnedProject(deps.store, owner, input.projectId);
  if (!projectDeleteConfirmationMatches(project.name, input.confirmationName)) return fail("Type the exact project name to confirm deletion", 400);

  const paths = (await deps.store.sql`select storage_path from public.feedback_attachments
    where project_id = ${project.id} and storage_path is not null` as Row[]).map((row) => row.storage_path as string);
  const [{ count }] = await deps.store.sql`select
    (select count(*) from public.feedback_submissions where project_id = ${project.id}) +
    (select count(*) from public.issues where project_id = ${project.id}) +
    (select count(*) from public.activity_events where project_id = ${project.id}) +
    (select count(*) from public.reporter_messages where project_id = ${project.id}) +
    (select count(*) from public.notification_deliveries where project_id = ${project.id}) +
    (select count(*) from public.feedback_attachments where project_id = ${project.id}) as count` as Row[];
  // Every project-owned row is removed by ON DELETE CASCADE in one statement.
  await deps.store.remove("projects", project.id);
  // Private files go after the rows; a storage failure leaves unreachable objects, never orphaned rows.
  for (let i = 0; i < paths.length; i += 100) await deps.storage.remove(paths.slice(i, i + 100)).catch(() => undefined);
  return json({ success: true, projectId: project.id, projectName: project.name, removedRecords: Number(count) });
};
