// In-process dependencies for handler tests: real PostgreSQL, fake auth/storage/email, no LLM.
import type { Row, Store } from "../_shared/db.ts";
import type { Deps, Handler, StorageAdapter } from "../_shared/runtime.ts";
import { runHandler } from "../_shared/runtime.ts";
import type { LlmAdapter } from "../_shared/llm.ts";
import { hashingEmbedder } from "../_shared/embeddings.ts";

export class MemoryStorage implements StorageAdapter {
  readonly files = new Map<string, { bytes: Uint8Array; contentType: string }>();
  async upload(path: string, file: Blob, contentType: string) {
    this.files.set(path, { bytes: new Uint8Array(await file.arrayBuffer()), contentType });
  }
  signedUrl(path: string, expiresInSeconds: number) {
    if (!this.files.has(path)) return Promise.reject(new Error("Object not found"));
    return Promise.resolve(`https://storage.test/${path}?expires=${expiresInSeconds}`);
  }
  remove(paths: string[]) { for (const path of paths) this.files.delete(path); return Promise.resolve(); }
  list(prefix: string) { return Promise.resolve([...this.files.keys()].filter((key) => key.startsWith(prefix))); }
  download(path: string) {
    const file = this.files.get(path);
    return file ? Promise.resolve(file.bytes) : Promise.reject(new Error("Object not found"));
  }
}

export interface TestDeps extends Deps {
  storage: MemoryStorage;
  sent: Row[];
}

/** 32 zero bytes, base64. Test-only. */
export const TEST_INTEGRATION_KEY = btoa(String.fromCharCode(...new Uint8Array(32)));

/** The `x-test-user` header stands in for a verified Supabase JWT. */
export function testDeps(store: Store, overrides: Partial<Deps> & { llm?: LlmAdapter | null } = {}): TestDeps {
  const sent: Row[] = [];
  return {
    store,
    userId: (req) => Promise.resolve(req.headers.get("x-test-user")),
    storage: new MemoryStorage(),
    email: { send: (input) => { sent.push(input); return Promise.resolve({ id: `msg-${sent.length}` }); } },
    llm: null,
    embedder: hashingEmbedder(),
    config: { appBaseUrl: "https://vensaos.com", notificationIntegrationEnabled: true, production: false },
    clientKey: (req) => Promise.resolve(req.headers.get("x-test-client")),
    cronSecret: "test-cron-secret",
    // Tests must stub outbound HTTP explicitly.
    fetch: () => Promise.reject(new Error("Network access is not allowed in tests")),
    integrationKey: TEST_INTEGRATION_KEY,
    sent,
    ...overrides,
  } as TestDeps;
}

export async function call(handler: Handler, deps: Deps, body: unknown, options: { user?: string; headers?: Record<string, string>; method?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", ...options.headers };
  if (options.user) headers["x-test-user"] = options.user;
  const request = new Request("https://functions.test/fn", {
    method: options.method ?? "POST", headers, body: options.method === "GET" ? undefined : JSON.stringify(body),
  });
  const response = await runHandler(handler, request, deps);
  return { status: response.status, headers: response.headers, body: await response.json().catch(() => null) as Row };
}
