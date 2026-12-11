// Direct PostgreSQL access for Edge Functions.
//
// Functions connect as the database owner (RLS does not apply), so every caller must
// perform its own authorization check before reading or writing tenant data.
//
// `Store` is a deliberately small helper over parameterized SQL: equality filters,
// ordering and limits run in PostgreSQL, integrity is enforced by constraints and
// triggers, and multi-step writes run inside `store.transaction(...)`. Use
// `store.sql` for anything more specific.

import { postgres } from "./deps.ts";

export type Row = Record<string, any>;
type Sql = ReturnType<typeof postgres>;
// Transaction and savepoint handles expose the same tagged-template API.
type Query = Sql;

export const TABLES = [
  "projects", "feedback_submissions", "issues", "issue_reports", "duplicate_suggestions",
  "activity_events", "reporter_access", "reporter_messages", "feedback_attachments",
  "notification_deliveries", "rate_limit_buckets", "ai_runs", "issue_search",
  "project_integrations", "project_api_keys", "project_members", "project_invitations",
] as const;
export type Table = typeof TABLES[number];

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const TABLE_SET = new Set<string>(TABLES);

function assertTable(table: string): void {
  if (!TABLE_SET.has(table)) throw new Error(`Unknown table: ${table}`);
}
function assertColumn(column: string): void {
  if (!IDENTIFIER.test(column)) throw new Error(`Invalid column: ${column}`);
}

export interface FindOptions {
  /** Column to order by; prefix with "-" for descending. */
  order?: string;
  limit?: number;
}

export type Where = Record<string, unknown>;

export class Store {
  #deferred: Array<(root: Store) => Promise<unknown>> | null;
  #root: Store;

  constructor(readonly sql: Query, deferred: Array<(root: Store) => Promise<unknown>> | null = null, root?: Store) {
    this.#deferred = deferred;
    this.#root = root ?? this;
  }

  get inTransaction(): boolean {
    return this.#deferred !== null;
  }

  async get(table: Table, id: string | null | undefined): Promise<Row | null> {
    assertTable(table);
    if (!id || !isUuid(id)) return null;
    const rows = await this.sql`select * from ${this.sql(table)} where id = ${id}`;
    return rows[0] ?? null;
  }

  /** Like `get`, but takes a row lock until the surrounding transaction ends. */
  async lock(table: Table, id: string): Promise<Row | null> {
    assertTable(table);
    if (!isUuid(id)) return null;
    const rows = await this.sql`select * from ${this.sql(table)} where id = ${id} for update`;
    return rows[0] ?? null;
  }

  async find(table: Table, where: Where = {}, options: FindOptions = {}): Promise<Row[]> {
    assertTable(table);
    const sql = this.sql;
    const order = options.order ? parseOrder(options.order) : null;
    const limit = options.limit && options.limit > 0 ? Math.min(options.limit, 5000) : null;
    return await sql`
      select * from ${sql(table)}
      ${whereClause(sql, where)}
      ${order ? sql`order by ${sql(order.column)} ${order.desc ? sql`desc nulls last` : sql`asc nulls first`}` : sql``}
      ${limit ? sql`limit ${limit}` : sql``}
    ` as Row[];
  }

  async first(table: Table, where: Where, options: FindOptions = {}): Promise<Row | null> {
    return (await this.find(table, where, { ...options, limit: 1 }))[0] ?? null;
  }

  async count(table: Table, where: Where = {}): Promise<number> {
    assertTable(table);
    const [row] = await this.sql`select count(*)::int as count from ${this.sql(table)} ${whereClause(this.sql, where)}`;
    return row.count;
  }

  async insert(table: Table, values: Row): Promise<Row> {
    assertTable(table);
    const clean = definedOnly(values);
    const [row] = await this.sql`insert into ${this.sql(table)} ${this.sql(clean, Object.keys(clean))} returning *`;
    return row;
  }

  /** Inserts unless a unique constraint matches; returns the new row or null. */
  async insertIfAbsent(table: Table, values: Row): Promise<Row | null> {
    assertTable(table);
    const clean = definedOnly(values);
    const [row] = await this.sql`
      insert into ${this.sql(table)} ${this.sql(clean, Object.keys(clean))}
      on conflict do nothing returning *`;
    return row ?? null;
  }

  /** Updates one row. `undefined` values clear the column. Throws when the row is missing. */
  async update(table: Table, id: string, patch: Row): Promise<Row> {
    const rows = await this.updateWhere(table, { id }, patch);
    if (!rows[0]) throw new Error(`${table} ${id} not found`);
    return rows[0];
  }

  /** Conditional update used for compare-and-set leases. Returns the updated rows. */
  async updateWhere(table: Table, where: Where, patch: Row): Promise<Row[]> {
    assertTable(table);
    const values = nullForUndefined(patch);
    const columns = Object.keys(values);
    if (!columns.length) return await this.find(table, where);
    if (!Object.keys(where).length) throw new Error("Refusing to update without a filter");
    return await this.sql`
      update ${this.sql(table)} set ${this.sql(values, columns)}
      ${whereClause(this.sql, where)} returning *` as Row[];
  }

  async remove(table: Table, id: string): Promise<void> {
    assertTable(table);
    await this.sql`delete from ${this.sql(table)} where id = ${id}`;
  }

  /**
   * Runs `fn` atomically. Work registered with `defer` (for example external email
   * dispatch) runs only after the transaction commits.
   */
  async transaction<T>(fn: (store: Store) => Promise<T>): Promise<T> {
    // Nested calls use a savepoint so a caught failure does not abort the outer transaction.
    if (this.#deferred) {
      const deferred = this.#deferred; const root = this.#root;
      return await (this.sql as any).savepoint((sp: Query) => fn(new Store(sp, deferred, root))) as T;
    }
    const deferred: Array<(root: Store) => Promise<unknown>> = [];
    const result = await (this.sql as Sql).begin((tx) => fn(new Store(tx as unknown as Sql, deferred, this))) as T;
    for (const task of deferred) await task(this).catch(() => undefined);
    return result;
  }

  /**
   * Schedules side effects (for example email dispatch) for after the surrounding
   * transaction commits. The task receives a non-transactional store. Outside a
   * transaction it runs immediately.
   */
  async defer(task: (root: Store) => Promise<unknown>): Promise<void> {
    if (this.#deferred) this.#deferred.push(task);
    else await task(this.#root);
  }
}

function parseOrder(order: string): { column: string; desc: boolean } {
  const desc = order.startsWith("-");
  const column = desc ? order.slice(1) : order;
  assertColumn(column);
  return { column, desc };
}

function whereClause(sql: Query, where: Where) {
  const entries = Object.entries(where).filter(([, value]) => value !== undefined);
  if (!entries.length) return sql``;
  const parts = entries.map(([column, value]) => {
    assertColumn(column);
    if (value === null) return sql`${sql(column)} is null`;
    if (Array.isArray(value)) return value.length ? sql`${sql(column)} in ${sql(value as any[])}` : sql`false`;
    return sql`${sql(column)} = ${value as any}`;
  });
  return sql`where ${parts.reduce((acc, part) => sql`${acc} and ${part}`)}`;
}

function definedOnly(values: Row): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(values)) {
    assertColumn(key);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function nullForUndefined(values: Row): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(values)) {
    assertColumn(key);
    out[key] = value === undefined ? null : value;
  }
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

const TIMESTAMP_TYPES = [1082, 1114, 1184];

/** Creates a pooled connection. `prepare: false` is required by the Supabase transaction pooler. */
export function connect(url: string, options: { max?: number } = {}): Sql {
  return postgres(url, {
    prepare: false,
    max: options.max ?? 3,
    idle_timeout: 20,
    connect_timeout: 10,
    onnotice: () => undefined,
    types: {
      date: {
        to: 1184,
        from: TIMESTAMP_TYPES,
        serialize: (value: unknown) => value instanceof Date ? value.toISOString() : value,
        parse: (value: string) => new Date(value).toISOString(),
      },
    },
  } as any);
}

let sharedSql: Sql | null = null;

/** Store for the deployed function runtime (SUPABASE_DB_URL is injected by Supabase). */
export function runtimeStore(): Store {
  if (!sharedSql) {
    const url = Deno.env.get("SUPABASE_DB_URL");
    if (!url) throw new Error("Database connection is not configured");
    sharedSql = connect(url);
  }
  return new Store(sharedSql);
}

/** Maps PostgreSQL constraint errors to safe client messages. */
export function constraintMessage(error: unknown): { status: number; message: string } | null {
  const code = (error as { code?: string })?.code;
  if (code === "23505") return { status: 409, message: "This record already exists" };
  if (code === "23503") return { status: 404, message: "A related record was not found" };
  if (code === "23514" || code === "22P02" || code === "22001") return { status: 400, message: "The request contains invalid values" };
  if (code === "42501") return { status: 403, message: "This change is not allowed" };
  return null;
}
