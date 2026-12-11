// Abuse protection: fixed-window rate limits stored in Postgres (no extra services).
import { sha256Hex } from "./crypto.ts";
import type { Store } from "./db.ts";
import { HttpError } from "./http-error.ts";

export interface RateLimitRule {
  /** Short scope name, e.g. "submit:client". */
  scope: string;
  limit: number;
  windowSeconds: number;
}

/** Public, unauthenticated endpoints. Limits are generous for people and tight for scripts. */
export const RATE_LIMITS = {
  submitPerClient: { scope: "submit:client", limit: 8, windowSeconds: 600 },
  submitPerProject: { scope: "submit:project", limit: 300, windowSeconds: 3600 },
  uploadPerClient: { scope: "upload:client", limit: 30, windowSeconds: 600 },
  trackingPerClient: { scope: "track:client", limit: 120, windowSeconds: 600 },
  reporterActionPerToken: { scope: "reporter:token", limit: 30, windowSeconds: 3600 },
  publicProjectPerClient: { scope: "project:client", limit: 240, windowSeconds: 600 },
  ingestPerKey: { scope: "ingest:key", limit: 600, windowSeconds: 3600 },
  askPerOwner: { scope: "ask:owner", limit: 60, windowSeconds: 3600 },
  mcpPerKey: { scope: "mcp:key", limit: 600, windowSeconds: 3600 },
} satisfies Record<string, RateLimitRule>;

export class RateLimitError extends HttpError {
  constructor(readonly retryAfterSeconds: number) {
    super(429, "Too many requests. Please wait a moment and try again.", { "Retry-After": String(retryAfterSeconds) });
  }
}

/** Counts one hit for `subject` under `rule`; throws `RateLimitError` once the window is full. */
export async function enforceRateLimit(store: Store, rule: RateLimitRule, subject: string | null | undefined): Promise<void> {
  if (!subject) return; // No stable identity (e.g. local calls): other limits still apply.
  const key = `${rule.scope}:${(await sha256Hex(subject)).slice(0, 40)}`;
  const [row] = await store.sql`select * from public.consume_rate_limit(${key}, ${rule.limit}, ${rule.windowSeconds})`;
  if (row && row.allowed === false) throw new RateLimitError(Number(row.retry_after_seconds) || rule.windowSeconds);
}
