import {
  bestEffortEnqueue,
  createEmailTrackingGrant,
  failurePatch,
  sanitizeDeliveryError,
  sendingLeaseExpired,
  ownerEmail,
  templateEnabled,
  type EnqueueInput,
} from "./notifications.ts";
import type { Row, Store } from "./db.ts";
import { renderNotification } from "./notification-templates.ts";
import { buildCanonicalUrl, buildOwnerIssueUrl, buildTrackingUrl, validateAppBaseUrl } from "./configuration.ts";

export interface EmailAdapter {
  send(input: { to: string; subject: string; body: string; from_name: string }): Promise<Row>;
}
export interface DispatchOptions {
  now?: Date;
  appBaseUrl: string;
  runtimeDeliveryEnabled: boolean;
  emailAdapter: EmailAdapter;
}

function terminal(status: unknown): boolean { return ["sent", "skipped", "dead_letter"].includes(String(status)); }

async function activity(store: Store, delivery: Row, eventType: string, metadata: Row) {
  const label = eventType === "notification_sent" ? "Email sent" : eventType === "notification_failed" || eventType === "notification_dead_lettered" ? "Email failed" : eventType === "notification_skipped" && metadata.reason === "preference_disabled" ? "Reporter did not opt in" : "Email skipped";
  await store.insert("activity_events", {
    project_id: delivery.project_id, issue_id: delivery.issue_id, submission_id: delivery.submission_id,
    event_type: eventType, actor_type: "system", actor_id: "system", internal_message: label, metadata,
  });
}

async function skip(store: Store, delivery: Row, reason: string): Promise<Row> {
  const updated = await store.update("notification_deliveries", delivery.id, {
    status: "skipped", last_error_code: reason, last_error_message: undefined, lease_expires_at: undefined,
  });
  await activity(store, delivery, "notification_skipped", { templateKey: delivery.template_key, reason });
  return updated;
}

export async function dispatchNotificationDelivery(store: Store, deliveryId: string, options: DispatchOptions): Promise<Row> {
  const now = options.now ?? new Date(); const nowIso = now.toISOString();
  let delivery = await store.get("notification_deliveries", deliveryId);
  if (!delivery) throw new Error("Notification delivery not found");
  if (terminal(delivery.status)) return delivery;
  if (delivery.status === "sending" && !sendingLeaseExpired(delivery, now)) return delivery;
  if (delivery.next_attempt_at && Date.parse(delivery.next_attempt_at) > now.getTime()) return delivery;

  const project = await store.get("projects", delivery.project_id);
  if (!project) return skip(store, delivery, "project_missing");
  const submission = delivery.submission_id ? await store.get("feedback_submissions", delivery.submission_id) : null;
  if (!templateEnabled(project, delivery.template_key, submission)) return skip(store, delivery, "preference_disabled");
  if (project.notification_delivery_enabled !== true) return skip(store, delivery, "delivery_disabled");
  // This environment gate defaults off. It prevents local forwarded calls from
  // reaching the hosted integration even if a project switch is changed during development.
  if (!options.runtimeDeliveryEnabled) return skip(store, delivery, "runtime_delivery_disabled");

  const recipient = delivery.recipient_type === "owner"
    ? await ownerEmail(store, project.owner_id)
    : submission?.reporter_email;
  if (!recipient) return skip(store, delivery, "recipient_missing");
  validateAppBaseUrl(options.appBaseUrl, true);

  const attempt = Number(delivery.attempt_count ?? 0) + 1;
  const leasePatch = { status: "sending", attempt_count: attempt, last_attempt_at: nowIso, sending_started_at: nowIso,
    lease_expires_at: new Date(now.getTime() + 3 * 60_000).toISOString() };
  const leaseFilter = delivery.status === "sending"
    ? { id: delivery.id, status: "sending", lease_expires_at: delivery.lease_expires_at }
    : { id: delivery.id, status: delivery.status };
  // Compare-and-set lease: only one dispatcher can move the row into "sending".
  const [locked] = await store.updateWhere("notification_deliveries", leaseFilter, leasePatch);
  if (!locked) return (await store.get("notification_deliveries", delivery.id))!;
  delivery = locked;

  let grant: Row | null = null;
  try {
    let trackingUrl: string | undefined;
    if (delivery.recipient_type === "reporter") {
      if (!submission) return skip(store, delivery, "recipient_missing");
      const created = await createEmailTrackingGrant(store, delivery, submission, now);
      grant = created.grant;
      trackingUrl = buildTrackingUrl(created.rawToken);
    }
    const issue = delivery.issue_id ? await store.get("issues", delivery.issue_id) : null;
    const ownerUrl = delivery.recipient_type === "owner"
      ? ["owner_daily_digest", "owner_weekly_intelligence"].includes(delivery.template_key) ? buildCanonicalUrl("/app/overview") : issue ? buildOwnerIssueUrl(issue.id) : buildCanonicalUrl("/app/inbox")
      : undefined;
    const rendered = renderNotification({
      templateKey: delivery.template_key, payload: delivery.payload ?? {}, publicCode: issue?.public_code,
      trackingUrl, ownerUrl,
    });
    const provider = await options.emailAdapter.send({ to: recipient, subject: rendered.subject, body: rendered.html, from_name: "VensaOS" });
    // Provider acceptance and this update cannot be one atomic transaction. A
    // crash between them can cause a retry to send twice; external email is at-least-once.
    const sent = await store.update("notification_deliveries", delivery.id, {
      status: "sent", sent_at: nowIso, provider_message_id: provider?.id ?? provider?.message_id,
      lease_expires_at: undefined, next_attempt_at: undefined, last_error_code: undefined, last_error_message: undefined,
    });
    await activity(store, delivery, "notification_sent", { templateKey: delivery.template_key, attempt });
    return sent;
  } catch (error) {
    if (grant) await store.update("reporter_access", grant.id, { revoked_at: nowIso }).catch(() => undefined);
    const sanitized = sanitizeDeliveryError(error); const failed = failurePatch(attempt, now);
    const updated = await store.update("notification_deliveries", delivery.id, {
      ...failed, last_error_code: sanitized.code, last_error_message: sanitized.message,
      lease_expires_at: undefined,
    });
    await activity(store, delivery, failed.status === "dead_letter" ? "notification_dead_lettered" : "notification_failed", {
      templateKey: delivery.template_key, attempt, errorCode: sanitized.code,
    });
    return updated;
  }
}

/** Enqueue then run eligibility/dispatch immediately (replaces entity Workflow triggers). */
export async function bestEffortEnqueueAndDispatch(
  store: Store,
  input: EnqueueInput,
  gate: DispatchOptions | null,
): Promise<Row | null> {
  const delivery = await bestEffortEnqueue(store, input);
  if (!delivery || !gate) return delivery;
  // Never call the email provider while holding a database transaction.
  if (store.inTransaction) {
    await store.defer((root) => dispatchOrRecord(root, input, delivery, gate));
    return delivery;
  }
  return await dispatchOrRecord(store, input, delivery, gate);
}

async function dispatchOrRecord(store: Store, input: EnqueueInput, delivery: Row, gate: DispatchOptions): Promise<Row> {
  try {
    return await dispatchNotificationDelivery(store, delivery.id, gate);
  } catch (error) {
    const sanitized = sanitizeDeliveryError(error);
    await store.insert("activity_events", {
      project_id: input.project.id, issue_id: input.issue?.id, submission_id: input.submission?.id,
      event_type: "notification_dispatch_failed", actor_type: "system", actor_id: "system",
      internal_message: "Direct notification dispatch failed.",
      metadata: { templateKey: input.templateKey, errorCode: sanitized.code, deliveryId: delivery.id },
    }).catch(() => undefined);
    return delivery;
  }
}
