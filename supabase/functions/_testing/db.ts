// Real-PostgreSQL test harness. Run `supabase/tests/reset-local-db.sh` first.
// Tests share one database and run sequentially; each test starts from empty tables.

import { connect, Store, type Row } from "../_shared/db.ts";

const URL = Deno.env.get("TEST_DATABASE_URL") ?? "postgres://postgres:postgres@localhost:5432/vensaos_test";
let sql: ReturnType<typeof connect> | null = null;

export function testStore(): Store {
  sql ??= connect(URL, { max: 4 });
  return new Store(sql);
}

export async function closeTestStore() {
  if (sql) await sql.end({ timeout: 1 });
  sql = null;
}

export async function resetData(store: Store) {
  await store.sql`
    do $$ declare t text; begin
      for t in select tablename from pg_tables where schemaname = 'public' loop
        execute format('truncate table public.%I cascade', t);
      end loop;
    end $$`;
  await store.sql`delete from auth.users`;
}

export async function createUser(store: Store, email = `owner-${crypto.randomUUID().slice(0, 8)}@example.com`): Promise<Row> {
  const [user] = await store.sql`insert into auth.users (email) values (${email}) returning *`;
  return user;
}

export async function createProject(store: Store, ownerId: string, values: Row = {}): Promise<Row> {
  return await store.insert("projects", {
    owner_id: ownerId,
    name: "Demo",
    slug: `demo-${crypto.randomUUID().slice(0, 8)}`,
    ...values,
  });
}

export async function createSubmission(store: Store, projectId: string, values: Row = {}): Promise<Row> {
  return await store.insert("feedback_submissions", {
    project_id: projectId,
    submission_key: crypto.randomUUID(),
    type: "bug",
    description: "Something is broken",
    processing_status: "pending",
    ...values,
  });
}

/** Defines a test that runs against a freshly emptied database. */
export function dbTest(name: string, fn: (store: Store) => Promise<void>) {
  Deno.test({
    name,
    sanitizeResources: false,
    sanitizeOps: false,
    async fn() {
      const store = testStore();
      await resetData(store);
      await fn(store);
    },
  });
}

/** Runs a query as an authenticated browser user (RLS applies), inside a rolled-back transaction. */
export async function asUser<T>(store: Store, userId: string | null, fn: (sql: Store["sql"]) => Promise<T>): Promise<T> {
  let result: T | undefined;
  let failure: unknown;
  await (store.sql as any).begin(async (tx: any) => {
    await tx.unsafe(`set local role ${userId ? "authenticated" : "anon"}`);
    if (userId) await tx`select set_config('request.jwt.claim.sub', ${userId}, true)`;
    try { result = await fn(tx); } catch (error) { failure = error; }
    await tx`select 1`.catch(() => undefined);
    throw new Rollback();
  }).catch((error: unknown) => { if (!(error instanceof Rollback)) throw error; });
  if (failure) throw failure;
  return result as T;
}

class Rollback extends Error {}

export const fixedAnalysis = (overrides: Row = {}) => ({
  summary: "CSV export button does nothing",
  feedbackType: "bug",
  category: "functionality",
  productArea: "Export",
  severity: "high",
  severityReasons: ["export blocked"],
  keywords: ["export", "csv"],
  reproducibility: "likely",
  coreWorkflowBlocked: true,
  confidence: 0.9,
  ...overrides,
});
