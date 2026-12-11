import { z } from "../_shared/deps.ts";
import { generateBrief } from "../_shared/engineering-brief.ts";
import { canAccessProject, HttpError, json, parseJson, requireUser, type Handler } from "../_shared/runtime.ts";

const schema = z.object({ issueId: z.string().uuid() });

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const { issueId } = await parseJson(req, schema, "Invalid brief request");
  const issue = await deps.store.get("issues", issueId);
  if (!issue || !(await canAccessProject(deps.store, owner, issue.project_id))) throw new HttpError(404, "Issue not found or access denied");
  const result = await generateBrief(deps.store, issueId, deps.llm);
  if (!result) throw new HttpError(404, "Issue not found or access denied");
  return json({ success: true, brief: result.brief, mode: result.mode });
};
