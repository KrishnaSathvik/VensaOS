// Request plumbing shared by every Edge Function: CORS, JSON parsing, authentication,
// safe error responses, and the production adapters (database, storage, email, LLM).
// Handlers receive `Deps`, so tests run them against the local database with fakes.

import { createClient, z } from "./deps.ts";
import { constraintMessage, isUuid, runtimeStore, type Row, type Store } from "./db.ts";
import { CANONICAL_APP_ORIGIN, resolveBackendConfiguration, type BackendConfiguration } from "./configuration.ts";
import type { DispatchOptions, EmailAdapter } from "./notification-dispatch.ts";
import { llmFromEnv, type LlmAdapter } from "./llm.ts";
import { supabaseEmbedder, type Embedder } from "./embeddings.ts";
import { budgetFromEnv, createIntelligence, parseRouteOverrides } from "./intelligence.ts";
import { TrackingAccessError } from "./reporter-workflow.ts";

export const ATTACHMENT_BUCKET = "feedback-attachments";

import { HttpError } from "./http-error.ts";
import { canAccessProject } from "./access.ts";
export { canAccessProject };
export { HttpError };

/** JSON bodies above this size are rejected before parsing; uploads have their own file limit. */
export const MAX_JSON_BODY_BYTES = 256 * 1024;
export const MAX_MULTIPART_BODY_BYTES = 11 * 1024 * 1024;

export interface StorageAdapter {
  upload(path: string, file: Blob, contentType: string): Promise<void>;
  signedUrl(path: string, expiresInSeconds: number): Promise<string>;
  remove(paths: string[]): Promise<void>;
  /** Lists object paths under a prefix (used when deleting a project). */
  list(prefix: string): Promise<string[]>;
  download?(path: string): Promise<Uint8Array>;
}

export interface Deps {
  store: Store;
  /** Resolves the authenticated Supabase Auth user id from the Authorization header. */
  userId(req: Request): Promise<string | null>;
  storage: StorageAdapter;
  email: EmailAdapter;
  llm: LlmAdapter | null;
  /** Text embeddings for semantic duplicate retrieval; null means full-text only. */
  embedder: Embedder | null;
  config: BackendConfiguration;
  /** Client network identity hash for abuse limits (never the raw IP). */
  clientKey?(req: Request): Promise<string | null>;
  /** Shared secret that scheduled jobs (pg_cron via pg_net) send in `x-cron-secret`. */
  cronSecret?: string | null;
  /** Outbound HTTP for integrations (GitHub). Injected so tests never reach the network. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Base64 AES-256 key that seals integration tokens; null disables integrations. */
  integrationKey?: string | null;
}

export type Handler = (req: Request, deps: Deps) => Promise<Response>;

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-vensa-key, mcp-protocol-version, mcp-session-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
  "Access-Control-Expose-Headers": "Retry-After",
};

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: CORS_HEADERS });
}

export function fail(message: string, status = 400, headers: Record<string, string> = {}): Response {
  return Response.json({ error: message }, { status, headers: { ...CORS_HEADERS, ...headers } });
}

export async function parseJson<T extends z.ZodTypeAny>(req: Request, schema: T, message = "Invalid request"): Promise<z.infer<T>> {
  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new HttpError(400, message);
  return parsed.data;
}

export async function requireUser(req: Request, deps: Deps): Promise<string> {
  const id = await deps.userId(req);
  if (!id) throw new HttpError(401, "Authentication required");
  return id;
}

/** Scheduled endpoints accept only the configured cron secret; they are disabled when it is unset. */
export function requireCronSecret(req: Request, deps: Deps): void {
  const expected = deps.cronSecret;
  if (!expected) throw new HttpError(503, "Scheduled jobs are not configured");
  const given = req.headers.get("x-cron-secret") ?? "";
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i];
  if (diff !== 0) throw new HttpError(401, "Invalid scheduler credentials");
}

/** Loads a project and checks that the caller owns it. Unknown and foreign projects look the same. */
/** Owner or member access to a project; 404 otherwise so ids are not confirmed to outsiders. */
export async function requireProjectAccess(store: Store, userId: string, projectId: string, message = "Project not found"): Promise<Row> {
  const project = isUuid(projectId) ? await store.get("projects", projectId) : null;
  if (!project || !(await canAccessProject(store, userId, project.id))) throw new HttpError(404, message);
  return project;
}

/** Owner-only actions: settings, integrations, API keys, team management and deletion. */
export async function requireOwnedProject(store: Store, ownerId: string, projectId: string, message = "Project not found"): Promise<Row> {
  const project = isUuid(projectId) ? await store.get("projects", projectId) : null;
  if (!project || project.owner_id !== ownerId) throw new HttpError(404, message);
  return project;
}

export function dispatchGate(deps: Deps): DispatchOptions {
  return {
    appBaseUrl: deps.config.appBaseUrl,
    runtimeDeliveryEnabled: deps.config.notificationIntegrationEnabled,
    emailAdapter: deps.email,
  };
}

/** Converts any thrown value into a response without leaking internals. */
export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) return fail(error.message, error.status, error.headers);
  if (error instanceof TrackingAccessError) return fail(error.message, error.status);
  const mapped = constraintMessage(error);
  if (mapped) return fail(mapped.message, mapped.status);
  console.error(JSON.stringify({ level: "error", message: error instanceof Error ? error.message.slice(0, 500) : "unknown error" }));
  return fail("Something went wrong. Please try again.", 500);
}

export async function runHandler(handler: Handler, req: Request, deps: Deps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return fail("Method not allowed", 405);
  const multipart = (req.headers.get("content-type") ?? "").startsWith("multipart/form-data");
  const length = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > (multipart ? MAX_MULTIPART_BODY_BYTES : MAX_JSON_BODY_BYTES)) {
    return fail("Request is too large", 413);
  }
  try { return await handler(req, deps); } catch (error) { return errorResponse(error); }
}

// ---------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------

function serviceClient() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("Supabase service credentials are not configured");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

function supabaseStorage(): StorageAdapter {
  const bucket = () => serviceClient().storage.from(ATTACHMENT_BUCKET);
  return {
    async upload(path, file, contentType) {
      // Paths are keyed by idempotency keys, so a retried upload may replace its own unfinished object.
      const { error } = await bucket().upload(path, file, { contentType, upsert: true });
      if (error) throw new Error("Private storage upload failed");
    },
    async signedUrl(path, expiresIn) {
      const { data, error } = await bucket().createSignedUrl(path, expiresIn);
      if (error || !data?.signedUrl) throw new Error("Temporary attachment access could not be created");
      return data.signedUrl;
    },
    async remove(paths) {
      if (!paths.length) return;
      const { error } = await bucket().remove(paths);
      if (error) throw new Error("Private storage removal failed");
    },
    async list(prefix) {
      const { data, error } = await bucket().list(prefix, { limit: 1000 });
      if (error) throw new Error("Private storage listing failed");
      return (data ?? []).map((item: { name: string }) => `${prefix}/${item.name}`);
    },
    async download(path) {
      const { data, error } = await bucket().download(path);
      if (error || !data) throw new Error("Private storage download failed");
      return new Uint8Array(await data.arrayBuffer());
    },
  };
}

/** Resend over HTTPS. Delivery still requires the runtime gate and the per-project switch. */
function resendEmail(): EmailAdapter {
  return {
    async send(input) {
      const apiKey = Deno.env.get("RESEND_API_KEY");
      const from = Deno.env.get("EMAIL_FROM");
      if (!apiKey || !from) throw new Error("Email delivery is not configured");
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from: `${input.from_name} <${from}>`, to: [input.to], subject: input.subject, html: input.body }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(`Email provider rejected the message (${response.status})`);
      return body as Row;
    },
  };
}

async function jwtUserId(req: Request): Promise<string | null> {
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token || token.split(".").length !== 3) return null;
  const { data, error } = await serviceClient().auth.getUser(token);
  if (error || !data?.user?.id) return null;
  return data.user.id;
}

async function hashedClientKey(req: Request): Promise<string | null> {
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (!forwarded) return null;
  const salt = Deno.env.get("ABUSE_HASH_SALT") ?? Deno.env.get("SUPABASE_URL") ?? "vensaos";
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${forwarded}`));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

let cachedDeps: Deps | null = null;

export function productionDeps(req: Request): Deps {
  const store = runtimeStore();
  cachedDeps ??= {
    store,
    userId: jwtUserId,
    storage: supabaseStorage(),
    email: resendEmail(),
    llm: null,
    embedder: supabaseEmbedder(),
    clientKey: hashedClientKey,
    cronSecret: Deno.env.get("CRON_SECRET") ?? null,
    fetch: (input, init) => fetch(input, init),
    integrationKey: Deno.env.get("INTEGRATION_ENCRYPTION_KEY") ?? null,
    config: resolveBackendConfiguration({
      appBaseUrl: Deno.env.get("APP_BASE_URL") ?? CANONICAL_APP_ORIGIN,
      notificationIntegrationEnabled: Deno.env.get("NOTIFICATION_INTEGRATION_ENABLED"),
      requestUrl: Deno.env.get("APP_BASE_URL") ?? req.url,
    }),
  };
  const provider = llmFromEnv();
  const llm = provider
    ? createIntelligence({
      provider, store, budget: budgetFromEnv(), overrides: parseRouteOverrides(Deno.env.get("AI_ROUTE_OVERRIDES")),
    })
    : null;
  return { ...cachedDeps, llm };
}

/** Entry point for a deployed function. */
export function serve(handler: Handler) {
  Deno.serve((req) => {
    let deps: Deps;
    try { deps = productionDeps(req); } catch (error) { return errorResponse(error); }
    return runHandler(handler, req, deps);
  });
}
