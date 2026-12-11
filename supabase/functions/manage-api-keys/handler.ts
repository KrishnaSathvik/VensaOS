import { z } from "../_shared/deps.ts";
import { sha256Hex } from "../_shared/crypto.ts";
import { HttpError, json, parseJson, requireOwnedProject, requireUser, type Handler } from "../_shared/runtime.ts";

const MAX_ACTIVE_KEYS = 5;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), projectId: z.string().uuid(), name: z.string().trim().min(1).max(80) }),
  z.object({ action: z.literal("revoke"), keyId: z.string().uuid() }),
]);

function randomChars(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => ALPHABET[byte % ALPHABET.length]).join("");
}

/** `vsk_` + 6-character prefix (shown in lists) + 40 random characters (secret). */
export function generateApiKey(): { key: string; prefix: string } {
  const prefix = `vsk_${randomChars(6)}`;
  return { key: `${prefix}${randomChars(40)}`, prefix };
}

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const input = await parseJson(req, schema, "Invalid API key request");
  const { store } = deps;

  if (input.action === "revoke") {
    const [revoked] = await store.sql`update public.project_api_keys set revoked_at = coalesce(revoked_at, now())
      where id = ${input.keyId} and owner_id = ${owner} returning id, revoked_at`;
    if (!revoked) throw new HttpError(404, "API key not found");
    return json({ success: true, keyId: revoked.id });
  }

  const project = await requireOwnedProject(store, owner, input.projectId);
  const active = await store.sql`select count(*)::int as n from public.project_api_keys where project_id = ${project.id} and revoked_at is null`;
  if (active[0].n >= MAX_ACTIVE_KEYS) throw new HttpError(409, `A project can have at most ${MAX_ACTIVE_KEYS} active keys. Revoke one first.`);
  const { key, prefix } = generateApiKey();
  const row = await store.insert("project_api_keys", { project_id: project.id, name: input.name, key_prefix: prefix, key_hash: await sha256Hex(key) });
  // The plaintext key is returned once and never stored.
  return json({ success: true, key, keyId: row.id, prefix });
};
