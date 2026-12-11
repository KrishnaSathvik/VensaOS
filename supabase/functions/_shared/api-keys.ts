// Project API keys (vsk_…): server-to-server credentials scoped to one project.
import type { Row, Store } from "./db.ts";
import { sha256Hex } from "./crypto.ts";
import { HttpError } from "./http-error.ts";

export const API_KEY_PATTERN = /^vsk_[A-Za-z0-9]{46}$/;

/** Reads a key from `x-vensa-key` or `Authorization: Bearer`. */
export function apiKeyFromRequest(req: Request): string {
  const header = req.headers.get("x-vensa-key")?.trim();
  if (header) return header;
  const auth = req.headers.get("authorization")?.trim() ?? "";
  return auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
}

/** Returns the active key row, or throws 401. */
export async function authenticateApiKey(store: Store, key: string): Promise<Row> {
  if (!API_KEY_PATTERN.test(key)) throw new HttpError(401, "A valid VensaOS API key is required");
  const [apiKey] = await store.sql`select * from public.project_api_keys where key_hash = ${await sha256Hex(key)} and revoked_at is null`;
  if (!apiKey) throw new HttpError(401, "This API key is invalid or has been revoked");
  return apiKey;
}

export async function touchApiKey(store: Store, apiKeyId: string) {
  await store.sql`update public.project_api_keys set last_used_at = now() where id = ${apiKeyId}`;
}
