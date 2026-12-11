import { resolveBackendConfiguration } from "./configuration.ts";
import { dispatchNotificationDelivery, type DispatchOptions, type EmailAdapter } from "./notification-dispatch.ts";
import { reconcileRecentNotifications } from "./notification-reconciliation.ts";
import {
  bestEffortEnqueue,
  digestIsDue,
  digestShouldQueue,
  localDateRangeUtc,
  notificationDedupeKey,
} from "./notifications.ts";
import { ownerOwnsProject } from "./reporter-workflow.ts";
import type { Row, Store } from "./db.ts";

export const MAINTENANCE_BATCH_SIZE = 20;
export const MAINTENANCE_PROJECT_BATCH_SIZE = 25;
export const MAINTENANCE_MIN_INTERVAL_MS = 5 * 60_000;
export const MAINTENANCE_LEASE_MS = 3 * 60_000;
export const MAINTENANCE_RECONCILE_LIMIT = 100;

export type MaintenanceStatus =
  | "ran"
  | "already_running"
  | "recently_run"
  | "unauthorized"
  | "no_project";

export interface MaintenanceSummary {
  status: MaintenanceStatus;
  processed: number;
  sent: number;
  failed: number;
  skipped: number;
  deadLettered: number;
  reconciled: number;
  digestsQueued: number;
  digestsSkippedEmpty: number;
  digestsDuplicate: number;
  projectsChecked: number;
  orphanAttachments: number;
  lastAttemptAt?: string | null;
  lastSuccessAt?: string | null;
  leaseExpiresAt?: string | null;
  emailDeliveryDisabled: boolean;
}

function emptySummary(partial: Partial<MaintenanceSummary> & Pick<MaintenanceSummary, "status">): MaintenanceSummary {
  return {
    processed: 0, sent: 0, failed: 0, skipped: 0, deadLettered: 0, reconciled: 0,
    digestsQueued: 0, digestsSkippedEmpty: 0, digestsDuplicate: 0,
    projectsChecked: 0, orphanAttachments: 0, emailDeliveryDisabled: true, ...partial,
  };
}

export function sanitizeMaintenanceSummary(summary: MaintenanceSummary): MaintenanceSummary {
  return {
    status: summary.status,
    processed: summary.processed,
    sent: summary.sent,
    failed: summary.failed,
    skipped: summary.skipped,
    deadLettered: summary.deadLettered,
    reconciled: summary.reconciled,
    digestsQueued: summary.digestsQueued,
    digestsSkippedEmpty: summary.digestsSkippedEmpty,
    digestsDuplicate: summary.digestsDuplicate,
    projectsChecked: summary.projectsChecked,
    orphanAttachments: summary.orphanAttachments,
    lastAttemptAt: summary.lastAttemptAt ?? null,
    lastSuccessAt: summary.lastSuccessAt ?? null,
    leaseExpiresAt: summary.leaseExpiresAt ?? null,
    emailDeliveryDisabled: summary.emailDeliveryDisabled,
  };
}

export async function acquireMaintenanceLease(
  store: Store,
  project: Row,
  now = new Date(),
  options: { bypassThrottle?: boolean; leaseHolder?: string } = {},
): Promise<{ acquired: boolean; reason?: "already_running" | "recently_run"; project: Row }> {
  const nowIso = now.toISOString();
  const throttleCutoff = new Date(now.getTime() - (options.bypassThrottle ? 0 : MAINTENANCE_MIN_INTERVAL_MS)).toISOString();
  const leaseHolder = options.leaseHolder ?? `maintenance:${crypto.randomUUID()}`;
  const [locked] = await store.sql`
    update public.projects set
      maintenance_lease_holder = ${leaseHolder},
      maintenance_lease_expires_at = ${new Date(now.getTime() + MAINTENANCE_LEASE_MS).toISOString()},
      maintenance_last_attempt_at = ${nowIso}
    where id = ${project.id}
      and (maintenance_lease_expires_at is null or maintenance_lease_expires_at <= ${nowIso})
      and (maintenance_last_attempt_at is null or maintenance_last_attempt_at <= ${throttleCutoff})
    returning *` as Row[];
  if (locked) return { acquired: true, project: locked };
  const fresh = (await store.get("projects", project.id)) ?? project;
  const freshExpiry = fresh.maintenance_lease_expires_at ? Date.parse(fresh.maintenance_lease_expires_at) : 0;
  return { acquired: false, reason: freshExpiry > now.getTime() ? "already_running" : "recently_run", project: fresh };
}

export async function releaseMaintenanceLease(store: Store, projectId: string, summary: MaintenanceSummary, now = new Date()) {
  const nowIso = now.toISOString();
  const patch: Row = {
    maintenance_lease_holder: undefined,
    maintenance_lease_expires_at: nowIso,
    maintenance_last_summary: sanitizeMaintenanceSummary(summary),
  };
  if (summary.status === "ran" && summary.failed === 0) patch.maintenance_last_success_at = nowIso;
  await store.update("projects", projectId, patch);
}

export async function prepareDueDigests(store: Store, now = new Date(), projectBatchSize = MAINTENANCE_PROJECT_BATCH_SIZE) {
  const projects = await store.sql`
    update public.projects set last_digest_scan_at = ${now.toISOString()}
    where id in (select id from public.projects order by last_digest_scan_at nulls first limit ${projectBatchSize} for update skip locked)
    returning *` as Row[];
  let queued = 0, skippedEmpty = 0, duplicate = 0;
  for (const project of projects) {
    if (project.daily_digest_enabled !== true) continue;
    const due = digestIsDue(project, now);
    if (!due.due || !due.localDate) continue;
    const range = localDateRangeUtc(due.localDate, project.digest_timezone ?? "UTC");
    const since = range.start.toISOString();
    const until = range.end.toISOString();
    const dedupeKey = notificationDedupeKey("digest", [project.id, due.localDate]);
    if (await store.first("notification_deliveries", { project_id: project.id, dedupe_key: dedupeKey })) {
      duplicate += 1;
      continue;
    }
    const [counts] = await store.sql`
      select
        (select count(*) from public.feedback_submissions where project_id = ${project.id} and created_at >= ${since} and created_at < ${until})::int as new_submissions,
        (select count(*) from public.issues where project_id = ${project.id} and created_at >= ${since} and created_at < ${until})::int as new_issues,
        (select count(*) from public.issues where project_id = ${project.id} and status not in ('resolved', 'dismissed', 'duplicate') and severity in ('critical', 'high'))::int as active_high,
        (select count(*) from public.duplicate_suggestions where project_id = ${project.id} and status = 'pending')::int as pending_duplicates,
        (select count(*) from public.feedback_submissions where project_id = ${project.id} and processing_status = 'failed')::int as failed_processing,
        (select count(*) from public.reporter_messages where project_id = ${project.id} and sender_type = 'reporter' and not is_read_by_owner)::int as unread_replies,
        (select count(*) from public.issues where project_id = ${project.id} and resolved_at >= ${since} and resolved_at < ${until})::int as resolved` as Row[];
    const attentionCount = counts.active_high + counts.pending_duplicates + counts.failed_processing + counts.unread_replies;
    if (!digestShouldQueue([attentionCount, counts.new_submissions, counts.new_issues, counts.resolved], project.daily_digest_include_empty === true)) {
      skippedEmpty += 1;
      await store.insert("activity_events", {
        project_id: project.id, event_type: "digest_skipped_empty",
        actor_type: "system", actor_id: "system", metadata: { localDate: due.localDate },
      });
      continue;
    }
    const topIssues = await store.sql`
      select public_code, title from public.issues
      where project_id = ${project.id} and status not in ('resolved', 'dismissed', 'duplicate') and severity in ('critical', 'high')
      order by priority_score desc limit 5` as Row[];
    const summary = `${counts.new_submissions} new submissions · ${counts.new_issues} new issues · ${counts.active_high} critical/high active · ${counts.pending_duplicates} duplicate suggestions · ${counts.failed_processing} processing failures · ${counts.unread_replies} unread replies · ${counts.resolved} resolved`;
    const delivery = await bestEffortEnqueue(store, {
      project, templateKey: "owner_daily_digest", recipientType: "owner", dedupeKey,
      payload: { productName: project.name, attentionCount, summary, topIssues: topIssues.map((issue: Row) => `${issue.public_code}: ${issue.title}`) },
    });
    if (delivery) queued += 1;
  }
  return { projectsChecked: projects.length, queued, skippedEmpty, duplicate };
}

/** Deliveries that are due: pending/failed past their backoff, or sending with an expired lease. */
export async function dueDeliveryIds(store: Store, now: Date, limit: number, projectIds?: string[]): Promise<string[]> {
  const nowIso = now.toISOString();
  const rows = await store.sql`
    select id from public.notification_deliveries
    where ((status in ('pending', 'failed') and (next_attempt_at is null or next_attempt_at <= ${nowIso}))
      or (status = 'sending' and lease_expires_at <= ${nowIso}))
      ${projectIds ? store.sql`and project_id in ${store.sql(projectIds)}` : store.sql``}
    order by created_at limit ${limit}` as Row[];
  return rows.map((row) => row.id as string);
}

export async function processNotificationBatch(
  store: Store,
  dispatchOptions: Omit<DispatchOptions, "emailAdapter"> & { emailAdapter: EmailAdapter },
  batchSize = MAINTENANCE_BATCH_SIZE,
) {
  const now = dispatchOptions.now ?? new Date();
  const reconciled = await reconcileRecentNotifications(store, now, MAINTENANCE_RECONCILE_LIMIT);
  const counts = { processed: 0, sent: 0, failed: 0, skipped: 0, deadLettered: 0, reconciled };
  for (const id of await dueDeliveryIds(store, now, batchSize)) {
    const result = await dispatchNotificationDelivery(store, id, dispatchOptions);
    counts.processed += 1;
    if (result.status === "sent") counts.sent += 1;
    else if (result.status === "failed") counts.failed += 1;
    else if (result.status === "skipped") counts.skipped += 1;
    else if (result.status === "dead_letter") counts.deadLettered += 1;
  }
  return counts;
}

export async function countOrphanAttachments(store: Store, projectId: string, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
  const [row] = await store.sql`
    select count(*)::int as count from public.feedback_attachments
    where project_id = ${projectId} and submission_id is null and upload_status <> 'deleted' and created_at <= ${cutoff}` as Row[];
  return row.count;
}

export async function runFreeMaintenance(options: {
  store: Store;
  ownerId: string;
  projectId?: string;
  bypassThrottle?: boolean;
  emailAdapter: EmailAdapter;
  appBaseUrl?: string;
  notificationIntegrationEnabled?: string | boolean | null;
  requestUrl?: string;
  now?: Date;
}): Promise<MaintenanceSummary> {
  const now = options.now ?? new Date();
  const config = resolveBackendConfiguration({
    appBaseUrl: options.appBaseUrl ?? "https://vensaos.com",
    notificationIntegrationEnabled: options.notificationIntegrationEnabled == null
      ? undefined
      : String(options.notificationIntegrationEnabled),
    requestUrl: options.requestUrl ?? "https://vensaos.com",
  });

  if (options.projectId) {
    const project = await options.store.get("projects", options.projectId);
    if (!project) return emptySummary({ status: "no_project", emailDeliveryDisabled: !config.notificationIntegrationEnabled });
    if (!ownerOwnsProject(options.ownerId, project)) {
      return emptySummary({ status: "unauthorized", emailDeliveryDisabled: !config.notificationIntegrationEnabled });
    }
  }

  const projects = options.projectId
    ? [await options.store.get("projects", options.projectId)].filter(Boolean) as Row[]
    : await options.store.find("projects", { owner_id: options.ownerId }, { order: "created_at", limit: 1 });
  const owned = projects.filter((project: Row) => ownerOwnsProject(options.ownerId, project));
  if (!owned.length) return emptySummary({ status: "no_project", emailDeliveryDisabled: !config.notificationIntegrationEnabled });

  const project = owned[0];
  const lease = await acquireMaintenanceLease(options.store, project, now, { bypassThrottle: options.bypassThrottle });
  if (!lease.acquired) {
    const prior = lease.project.maintenance_last_summary && typeof lease.project.maintenance_last_summary === "object"
      ? lease.project.maintenance_last_summary as Partial<MaintenanceSummary>
      : {};
    return emptySummary({
      ...prior,
      status: lease.reason === "already_running" ? "already_running" : "recently_run",
      lastAttemptAt: lease.project.maintenance_last_attempt_at,
      lastSuccessAt: lease.project.maintenance_last_success_at,
      leaseExpiresAt: lease.project.maintenance_lease_expires_at,
      emailDeliveryDisabled: project.notification_delivery_enabled !== true || !config.notificationIntegrationEnabled,
    });
  }

  try {
    const queue = await processNotificationBatch(options.store, {
      now,
      appBaseUrl: config.appBaseUrl,
      runtimeDeliveryEnabled: config.notificationIntegrationEnabled,
      emailAdapter: options.emailAdapter,
    });
    const digests = await prepareDueDigests(options.store, now);
    const orphanAttachments = await countOrphanAttachments(options.store, project.id, now);
    const summary = sanitizeMaintenanceSummary({
      status: "ran",
      processed: queue.processed,
      sent: queue.sent,
      failed: queue.failed,
      skipped: queue.skipped,
      deadLettered: queue.deadLettered,
      reconciled: queue.reconciled,
      digestsQueued: digests.queued,
      digestsSkippedEmpty: digests.skippedEmpty,
      digestsDuplicate: digests.duplicate,
      projectsChecked: digests.projectsChecked,
      orphanAttachments,
      lastAttemptAt: lease.project.maintenance_last_attempt_at,
      lastSuccessAt: now.toISOString(),
      leaseExpiresAt: lease.project.maintenance_lease_expires_at,
      emailDeliveryDisabled: project.notification_delivery_enabled !== true || !config.notificationIntegrationEnabled,
    });
    await releaseMaintenanceLease(options.store, project.id, summary, now);
    return summary;
  } catch (error) {
    const failed = emptySummary({
      status: "ran",
      failed: 1,
      lastAttemptAt: lease.project.maintenance_last_attempt_at,
      emailDeliveryDisabled: project.notification_delivery_enabled !== true || !config.notificationIntegrationEnabled,
    });
    await releaseMaintenanceLease(options.store, project.id, failed, now).catch(() => undefined);
    throw error;
  }
}
