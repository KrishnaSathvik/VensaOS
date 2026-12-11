import { z } from "../_shared/deps.ts";
import { generateBrief } from "../_shared/engineering-brief.ts";
import { createGitHubIssue, GitHubError } from "../_shared/github.ts";
import { decryptSecret } from "../_shared/secret-box.ts";
import { canAccessProject, HttpError, json, parseJson, requireUser, type Handler } from "../_shared/runtime.ts";

const schema = z.object({ issueId: z.string().uuid() });

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const { issueId } = await parseJson(req, schema, "Invalid request");
  const { store } = deps;
  const issue = await store.get("issues", issueId);
  if (!issue || !(await canAccessProject(store, owner, issue.project_id))) throw new HttpError(404, "Issue not found or access denied");
  if (issue.github_issue_url) {
    return json({ success: true, idempotent: true, url: issue.github_issue_url, number: issue.github_issue_number });
  }
  if (!deps.integrationKey || !deps.fetch) throw new HttpError(503, "Integrations are not configured on this server yet");
  const integration = await store.first("project_integrations", { project_id: issue.project_id, provider: "github" });
  if (!integration) throw new HttpError(409, "Connect a GitHub repository in Integrations first");

  const brief = issue.engineering_brief ?? (await generateBrief(store, issue.id, deps.llm))?.brief ?? "";
  const token = await decryptSecret(integration.secret_ciphertext, deps.integrationKey).catch(() => {
    throw new HttpError(409, "The GitHub connection needs to be reconnected");
  });

  // The row lock makes concurrent clicks create one GitHub issue.
  return await store.transaction(async (tx) => {
    const locked = await tx.lock("issues", issue.id);
    if (locked?.github_issue_url) {
      return json({ success: true, idempotent: true, url: locked.github_issue_url, number: locked.github_issue_number });
    }
    let created;
    try {
      created = await createGitHubIssue(deps.fetch!, token, integration.config.repository, {
        title: `[${issue.public_code}] ${issue.title}`, body: brief,
      });
    } catch (error) {
      if (error instanceof GitHubError) throw new HttpError(error.status, error.message);
      throw new HttpError(502, "GitHub could not be reached. Try again in a moment.");
    }
    await tx.update("issues", issue.id, { github_issue_url: created.htmlUrl, github_issue_number: created.number });
    await tx.insert("activity_events", {
      project_id: issue.project_id, issue_id: issue.id, event_type: "github_issue_created", actor_type: "owner", actor_id: owner,
      internal_message: `Created GitHub issue #${created.number} in ${integration.config.repository}.`,
      metadata: { url: created.htmlUrl, number: created.number },
    });
    return json({ success: true, idempotent: false, url: created.htmlUrl, number: created.number });
  });
};
