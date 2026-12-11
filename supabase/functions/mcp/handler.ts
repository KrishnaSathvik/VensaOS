// MCP endpoint: POST JSON-RPC messages with `Authorization: Bearer vsk_…` (a project API key).
import { enforceRateLimit, RATE_LIMITS } from "../_shared/abuse.ts";
import { apiKeyFromRequest, authenticateApiKey, touchApiKey } from "../_shared/api-keys.ts";
import { handleMcpMessage } from "../_shared/mcp.ts";
import { CORS_HEADERS, HttpError, type Handler } from "../_shared/runtime.ts";

export const handler: Handler = async (req, deps) => {
  const apiKey = await authenticateApiKey(deps.store, apiKeyFromRequest(req));
  await enforceRateLimit(deps.store, RATE_LIMITS.mcpPerKey, apiKey.id);
  const project = await deps.store.get("projects", apiKey.project_id);
  if (!project) throw new HttpError(401, "This API key is invalid or has been revoked");

  const body = await req.json().catch(() => undefined);
  if (body === undefined) {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400, headers: CORS_HEADERS });
  }
  const response = await handleMcpMessage({ store: deps.store, projectId: project.id, embedder: deps.embedder }, body);
  await touchApiKey(deps.store, apiKey.id);
  if (!response) return new Response(null, { status: 202, headers: CORS_HEADERS });
  return Response.json(response, { headers: CORS_HEADERS });
};
