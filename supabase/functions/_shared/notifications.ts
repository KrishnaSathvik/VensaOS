import { generateTrackingToken, sha256Hex } from "./crypto.ts";
import type { Row, Store } from "./db.ts";
export type { Row } from "./db.ts";

export const NOTIFICATION_TEMPLATES = [
  "owner_critical_issue", "owner_reporter_reply", "reporter_information_requested",
  "reporter_status_update", "reporter_issue_resolved", "reporter_issue_reopened", "owner_daily_digest",
  "owner_weekly_intelligence",
] as const;
export type NotificationTemplate = typeof NOTIFICATION_TEMPLATES[number];
export type RecipientType = "owner" | "reporter";

export interface EnqueueInput {
  project: Row;
  templateKey: NotificationTemplate;
  recipientType: RecipientType;
  dedupeKey: string;
  issue?: Row;
  submission?: Row;
  activityEventId?: string;
  reporterMessageId?: string;
  payload?: Row;
}

export function reporterEmailEligible(project: Row, submission?: Row | null): boolean {
  return project.reporter_status_emails_enabled !== false &&
    submission?.reporter_email_updates_enabled === true && !!submission?.reporter_email;
}

export function templateEnabled(project: Row, template: NotificationTemplate, submission?: Row | null): boolean {
  if (template === "owner_critical_issue") return project.critical_alerts_enabled !== false;
  if (template === "owner_reporter_reply") return project.owner_reply_alerts_enabled !== false;
  if (template === "owner_daily_digest") return project.daily_digest_enabled === true;
  if (template === "owner_weekly_intelligence") return project.weekly_report_enabled === true;
  return reporterEmailEligible(project, submission);
}

export function notificationDedupeKey(kind: "reporter_status" | "reporter_reply" | "critical" | "digest" | "weekly", values: string[]): string {
  return `${kind}:${values.join(":")}`;
}

export function safeExcerpt(value: unknown, max = 240): string {
  const text = typeof value === "string" ? value.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email hidden]").replace(/\s+/g, " ").trim() : "";
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function safeNotificationPayload(value: Row = {}): Row {
  const forbidden = /(email|token|storage|uri|internal|provider)/i;
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => !forbidden.test(key) &&
    (["string", "number", "boolean"].includes(typeof item) || Array.isArray(item))).map(([key,item])=>[
      key, typeof item === "string" ? safeExcerpt(item, 2000) : Array.isArray(item) ? item.filter((entry)=>["string","number","boolean"].includes(typeof entry)).map((entry)=>typeof entry === "string"?safeExcerpt(entry,1000):entry) : item,
    ]));
}

export function isValidIanaTimezone(value: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }).format(); return true; } catch { return false; }
}

export function validateDigestSettings(timezone: unknown, hour: unknown): string | null {
  if (typeof timezone !== "string" || !isValidIanaTimezone(timezone)) return "Choose a valid IANA timezone";
  if (!Number.isInteger(hour) || Number(hour) < 0 || Number(hour) > 23) return "Digest hour must be an integer from 0 through 23";
  return null;
}

export function localDateAndHour(date: Date, timezone: string): { localDate: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return { localDate: `${value("year")}-${value("month")}-${value("day")}`, hour: Number(value("hour")) };
}

export function digestIsDue(project: Row, now = new Date()): { due: boolean; localDate: string | null } {
  const timezone = project.digest_timezone ?? "UTC";
  const hour = project.digest_hour_local ?? 9;
  if (project.daily_digest_enabled !== true || validateDigestSettings(timezone, hour)) return { due: false, localDate: null };
  const local = localDateAndHour(now, timezone);
  // A project remains due after its configured hour until the per-local-date
  // dedupe record exists. This lets bounded rotating batches catch up safely.
  return { due: local.hour >= hour, localDate: local.localDate };
}

function localParts(date: Date, timezone: string): number[] {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return [value("year"), value("month"), value("day"), value("hour"), value("minute"), value("second")];
}

function zonedMidnightUtc(year: number, month: number, day: number, timezone: string): Date {
  const desired = Date.UTC(year, month - 1, day); let guess = desired;
  for (let pass = 0; pass < 4; pass += 1) {
    const [y, m, d, h, minute, second] = localParts(new Date(guess), timezone);
    guess += desired - Date.UTC(y, m - 1, d, h, minute, second);
  }
  return new Date(guess);
}

export function localDateRangeUtc(localDate: string, timezone: string): { start: Date; end: Date } {
  const [year, month, day] = localDate.split("-").map(Number); const next = new Date(Date.UTC(year, month - 1, day + 1));
  return { start: zonedMidnightUtc(year, month, day, timezone), end: zonedMidnightUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), timezone) };
}

export function digestShouldQueue(counts: number[], includeEmpty: boolean): boolean {
  return includeEmpty || counts.some((count) => count > 0);
}

export function criticalAlertReasons(before: Row, after: Row, reopened = false): string[] {
  const reasons: string[] = [];
  if (before.severity !== "critical" && after.severity === "critical") reasons.push("Severity changed to critical");
  if (Number(before.priority_score ?? 0) < 80 && Number(after.priority_score ?? 0) >= 80) reasons.push("Priority crossed the critical threshold");
  if (reopened && after.severity === "critical") reasons.push("A resolved critical issue was reopened");
  return reasons;
}

export function retryDelayMs(attemptCount: number): number | null {
  return [5, 15, 60][attemptCount - 1] != null ? [5, 15, 60][attemptCount - 1] * 60_000 : null;
}

export function failurePatch(attemptCount: number, now = new Date()): Row {
  const delay = retryDelayMs(attemptCount);
  return delay == null
    ? { status: "dead_letter", attempt_count: attemptCount, next_attempt_at: undefined }
    : { status: "failed", attempt_count: attemptCount, next_attempt_at: new Date(now.getTime() + delay).toISOString() };
}

export function sendingLeaseExpired(delivery: Row, now = new Date()): boolean {
  return delivery.status === "sending" && !!delivery.lease_expires_at && Date.parse(delivery.lease_expires_at) <= now.getTime();
}

export function ownerCanRetryNotification(owner: string | null, project: Row | null, delivery: Row | null): boolean {
  return !!owner && !!project && !!delivery && project.owner_id === owner && delivery.project_id === project.id &&
    ["failed", "dead_letter"].includes(delivery.status);
}

export function sanitizeDeliveryError(error: unknown): { code: string; message: string } {
  const raw = error instanceof Error ? error.message : String(error ?? "Delivery failed");
  const message = raw
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted email]")
    .replace(/(?:token|authorization|bearer|api[_ -]?key)[=: ]+[^\s,;]+/gi, "$1=[redacted]")
    .slice(0, 500);
  return { code: error instanceof Error ? error.name.slice(0, 80) || "delivery_error" : "delivery_error", message };
}

export async function enqueueNotification(store: Store, input: EnqueueInput): Promise<Row | null> {
  if (!templateEnabled(input.project, input.templateKey, input.submission)) return null;
  return await store.transaction(async (tx) => {
    // The unique (project_id, dedupe_key) constraint makes concurrent enqueues safe.
    const delivery = await tx.insertIfAbsent("notification_deliveries", {
      project_id: input.project.id,
      issue_id: input.issue?.id,
      submission_id: input.submission?.id,
      activity_event_id: input.activityEventId,
      reporter_message_id: input.reporterMessageId,
      recipient_type: input.recipientType,
      template_key: input.templateKey,
      channel: "email",
      dedupe_key: input.dedupeKey,
      status: "pending",
      attempt_count: 0,
      payload: safeNotificationPayload(input.payload),
    });
    if (!delivery) return await tx.first("notification_deliveries", { project_id: input.project.id, dedupe_key: input.dedupeKey });
    const digest = input.templateKey === "owner_daily_digest" || input.templateKey === "owner_weekly_intelligence";
    await tx.insert("activity_events", {
      project_id: input.project.id, issue_id: input.issue?.id, submission_id: input.submission?.id,
      event_type: digest ? "digest_queued" : "notification_queued",
      actor_type: "system", actor_id: "system", internal_message: digest ? "Digest queued" : "Email queued",
      metadata: { templateKey: input.templateKey, deliveryId: delivery.id },
    });
    return { ...delivery, created: true };
  });
}

export async function bestEffortEnqueue(store: Store, input: EnqueueInput): Promise<Row | null> {
  try { return await enqueueNotification(store, input); }
  catch (error) {
    const sanitized = sanitizeDeliveryError(error);
    await store.insert("activity_events", {
      project_id: input.project.id, issue_id: input.issue?.id, submission_id: input.submission?.id,
      event_type: "notification_queue_failed", actor_type: "system", actor_id: "system",
      internal_message: "Notification queueing failed.",
      metadata: { templateKey: input.templateKey, errorCode: sanitized.code },
    }).catch(() => undefined);
    return null;
  }
}

export async function createEmailTrackingGrant(store: Store, delivery: Row, submission: Row, now = new Date()): Promise<{ grant: Row; rawToken: string }> {
  const rawToken = generateTrackingToken();
  const grant = await store.insert("reporter_access", {
    project_id: delivery.project_id, submission_id: submission.id,
    token_hash: await sha256Hex(rawToken), purpose: "email_notification", notification_delivery_id: delivery.id,
    expires_at: new Date(now.getTime() + 30 * 24 * 60 * 60_000).toISOString(),
  });
  return { grant, rawToken };
}

/** Owner identity is the auth user id; the address is read from Supabase Auth when needed. */
export async function ownerEmail(store: Store, ownerId: string | null | undefined): Promise<string | null> {
  if (!ownerId) return null;
  const [row] = await store.sql`select email from auth.users where id = ${ownerId}`;
  return row?.email ?? null;
}
