// Project access: the owner and the project's team members.
import { isUuid, type Store } from "./db.ts";

/** True for the project's owner and its team members. */
export async function canAccessProject(store: Store, userId: string, projectId: string | null | undefined): Promise<boolean> {
  if (!projectId || !isUuid(projectId)) return false;
  const [row] = await store.sql`
    select 1 from public.projects where id = ${projectId} and owner_id = ${userId}
    union all
    select 1 from public.project_members where project_id = ${projectId} and user_id = ${userId}
    limit 1`;
  return !!row;
}
