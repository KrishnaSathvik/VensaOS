import { bestEffortEnqueue, notificationDedupeKey, safeExcerpt, type NotificationTemplate } from "./notifications.ts";
import type { Row, Store } from "./db.ts";

// Duplicate deliveries are impossible: notification_deliveries has a unique
// (project_id, dedupe_key) constraint and enqueue uses insert-on-conflict.

/**
 * Re-enqueues notifications for recent activity whose direct enqueue may have failed.
 * Every enqueue is keyed by a deterministic dedupe key, so this is safe to repeat.
 */
export async function reconcileRecentNotifications(store: Store, now = new Date(), limit = 100): Promise<number> {
  const since = new Date(now.getTime() - 48 * 60 * 60_000).toISOString();
  const events = await store.sql`
    select * from public.activity_events
    where created_at >= ${since}
      and (event_type in ('issue_critical_alert', 'reporter_follow_up', 'information_requested', 'issue_resolved', 'issue_reopened')
        or (event_type in ('public_update_added', 'issue_status_changed', 'work_started', 'testing_started') and public_message is not null))
    order by created_at desc limit ${limit}` as Row[];
  let created = 0;
  const counted = (result: Row | null) => { if (result?.created) created += 1; };
  for (const event of events) {
    const project = await store.get("projects", event.project_id);
    const issue = event.issue_id ? await store.get("issues", event.issue_id) : null;
    if (!project) continue;
    if (event.event_type === "issue_critical_alert" && issue) {
      counted(await bestEffortEnqueue(store, {
        project, issue, templateKey: "owner_critical_issue", recipientType: "owner",
        dedupeKey: notificationDedupeKey("critical", [issue.id, String(event.metadata?.criticalAlertVersion ?? issue.critical_alert_version ?? 0)]),
        activityEventId: event.id, payload: criticalPayload(project, issue, event.metadata?.reason),
      }));
      continue;
    }
    if (event.event_type === "reporter_follow_up" && event.submission_id && issue) {
      const message = await store.first("reporter_messages",
        { submission_id: event.submission_id, issue_id: issue.id, sender_type: "reporter" }, { order: "-created_at" });
      if (!message) continue;
      counted(await bestEffortEnqueue(store, {
        project, issue, templateKey: "owner_reporter_reply", recipientType: "owner",
        dedupeKey: notificationDedupeKey("reporter_reply", [message.id, project.owner_id]),
        reporterMessageId: message.id, activityEventId: event.id,
        payload: { productName: project.name, issueTitle: issue.title, status: issue.status, message: safeExcerpt(message.body) },
      }));
      continue;
    }
    const template = reporterTemplate(event);
    if (!template || !issue) continue;
    const submissions = await store.sql`
      select s.* from public.issue_reports r join public.feedback_submissions s on s.id = r.submission_id
      where r.issue_id = ${issue.id} and r.review_status <> 'rejected' order by r.created_at limit 100` as Row[];
    for (const submission of submissions) {
      counted(await bestEffortEnqueue(store, {
        project, issue, submission, templateKey: template, recipientType: "reporter",
        dedupeKey: notificationDedupeKey("reporter_status", [event.id, submission.id]), activityEventId: event.id,
        payload: { productName: project.name, issueTitle: issue.title, status: issue.status, message: safeExcerpt(event.public_message ?? issue.public_resolution_note) },
      }));
    }
  }
  return created;
}

export function reporterTemplate(event: Row): NotificationTemplate | null {
  if (event.actor_type !== "owner") return null;
  if (event.event_type === "information_requested") return "reporter_information_requested";
  if (event.event_type === "issue_resolved") return "reporter_issue_resolved";
  if (event.event_type === "issue_reopened") return "reporter_issue_reopened";
  if (["public_update_added", "issue_status_changed", "work_started", "testing_started"].includes(event.event_type) && event.public_message) return "reporter_status_update";
  return null;
}

export function criticalPayload(project: Row, issue: Row, reason: unknown): Row {
  return {
    productName: project.name, issueTitle: issue.title, severity: issue.severity, priorityScore: issue.priority_score,
    priorityExplanation: issue.priority_explanation ?? [], reportCount: issue.report_count ?? 0,
    affectedUserCount: issue.affected_user_count ?? 0, alertReason: safeExcerpt(reason, 300),
  };
}

