import { z } from "../_shared/deps.ts";
import { GitHubError, verifyRepository } from "../_shared/github.ts";
import { encryptSecret } from "../_shared/secret-box.ts";
import { HttpError, json, parseJson, requireOwnedProject, requireUser, type Handler } from "../_shared/runtime.ts";

const schema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("connect"), projectId: z.string().uuid(), provider: z.literal("github"),
    repository: z.string().trim().min(3).max(201), token: z.string().trim().min(20).max(400),
  }),
  z.object({ action: z.literal("disconnect"), projectId: z.string().uuid(), provider: z.literal("github") }),
]);

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const input = await parseJson(req, schema, "Invalid integration request");
  const project = await requireOwnedProject(deps.store, owner, input.projectId);

  if (input.action === "disconnect") {
    await deps.store.sql`delete from public.project_integrations where project_id = ${project.id} and provider = 'github'`;
    return json({ success: true, connected: false });
  }

  if (!deps.integrationKey || !deps.fetch) throw new HttpError(503, "Integrations are not configured on this server yet");
  let verified;
  try {
    verified = await verifyRepository(deps.fetch, input.token, input.repository);
  } catch (error) {
    if (error instanceof GitHubError) throw new HttpError(error.status, error.message);
    throw new HttpError(502, "GitHub could not be reached. Try again in a moment.");
  }
  const sealed = await encryptSecret(input.token, deps.integrationKey);
  const config = { repository: verified.fullName, repositoryUrl: verified.htmlUrl };
  await deps.store.sql`
    insert into public.project_integrations (project_id, provider, config, secret_ciphertext)
    values (${project.id}, 'github', ${deps.store.sql.json(config)}, ${sealed})
    on conflict (project_id, provider) do update set config = excluded.config, secret_ciphertext = excluded.secret_ciphertext`;
  return json({ success: true, connected: true, config });
};
