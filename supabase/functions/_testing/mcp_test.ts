// Phase 9: the read-only MCP server, authenticated with project API keys.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { createProject, createUser, dbTest } from "./db.ts";
import { call, testDeps } from "./deps.ts";
import { randomIssueCode } from "../_shared/crypto.ts";
import type { Row, Store } from "../_shared/db.ts";
import { handler as manageApiKeys } from "../manage-api-keys/handler.ts";
import { handler as mcp } from "../mcp/handler.ts";

async function setup(store: Store) {
  const owner = await createUser(store);
  const project = await createProject(store, owner.id);
  const deps = testDeps(store);
  const created = await call(manageApiKeys, deps, { action: "create", projectId: project.id, name: "Agent" }, { user: owner.id });
  const issue = await store.insert("issues", {
    project_id: project.id, owner_id: owner.id, public_code: randomIssueCode(), status: "open",
    title: "CSV export button does nothing", description: "Export on reports never downloads", severity: "high",
    priority_score: 70, engineering_brief: "## Summary\nExport is broken.",
  });
  const rpc = (body: unknown, key = created.body.key as string) =>
    call(mcp, deps, body, { headers: { authorization: `Bearer ${key}` } });
  return { owner, project, deps, key: created.body.key as string, keyId: created.body.keyId as string, issue, rpc };
}

dbTest("MCP initializes, negotiates the protocol version and lists read-only tools", async (store) => {
  const { rpc } = await setup(store);
  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  assertEquals(init.status, 200);
  assertEquals(init.body.result.protocolVersion, "2025-06-18");
  assertEquals(init.body.result.serverInfo.name, "vensaos");
  const unknownVersion = await rpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  assertEquals(unknownVersion.body.result.protocolVersion, "2025-11-25");

  const notification = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  assertEquals(notification.status, 202);

  const tools = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  const names = tools.body.result.tools.map((tool: Row) => tool.name);
  assertEquals(names, ["search_issues", "get_issue", "list_priority_issues", "get_insights"]);
  assert(tools.body.result.tools.every((tool: Row) => tool.annotations.readOnlyHint === true));

  const missing = await rpc({ jsonrpc: "2.0", id: 4, method: "resources/list" });
  assertEquals(missing.body.error.code, -32601);
});

dbTest("MCP tools search, read and list issues within the key's project only", async (store) => {
  const { owner, issue, rpc } = await setup(store);
  const other = await createProject(store, owner.id);
  const foreign = await store.insert("issues", {
    project_id: other.id, owner_id: owner.id, public_code: randomIssueCode(), status: "open", title: "CSV export elsewhere",
  });

  const search = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_issues", arguments: { query: "csv export not downloading" } } });
  assertEquals(search.body.result.structuredContent.issues[0].publicCode, issue.public_code);
  assert(!JSON.stringify(search.body.result).includes(foreign.public_code));

  const read = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_issue", arguments: { code: issue.public_code.toLowerCase() } } });
  assertEquals(read.body.result.structuredContent.engineeringBrief, "## Summary\nExport is broken.");
  assertEquals(JSON.parse(read.body.result.content[0].text).code, issue.public_code);

  const crossProject = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_issue", arguments: { code: foreign.public_code } } });
  assertEquals(crossProject.body.result.isError, true);

  const list = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_priority_issues", arguments: { limit: 5 } } });
  assertEquals(list.body.result.structuredContent.issues.map((row: Row) => row.code), [issue.public_code]);

  const insights = await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_insights", arguments: {} } });
  assert(Array.isArray(insights.body.result.structuredContent.insights));

  const invalid = await rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get_issue", arguments: { code: "nope" } } });
  assertEquals(invalid.body.result.isError, true);
  const unknown = await rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "delete_everything", arguments: {} } });
  assertEquals(unknown.body.error.code, -32602);
});

dbTest("MCP rejects missing, malformed and revoked keys", async (store) => {
  const { owner, deps, keyId, rpc } = await setup(store);
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  assertEquals((await call(mcp, deps, ping)).status, 401);
  assertEquals((await rpc(ping, "vsk_short")).status, 401);
  assertEquals((await rpc(ping)).status, 200);
  await call(manageApiKeys, deps, { action: "revoke", keyId }, { user: owner.id });
  assertEquals((await rpc(ping)).status, 401);
});

dbTest("MCP answers invalid JSON-RPC with protocol errors", async (store) => {
  const { rpc } = await setup(store);
  assertEquals((await rpc([{ jsonrpc: "2.0", id: 1, method: "ping" }])).body.error.code, -32600);
  assertEquals((await rpc({ id: 1, method: "ping" })).body.error.code, -32600);
});
