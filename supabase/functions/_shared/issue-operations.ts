import { randomIssueCode } from "./crypto.ts";
import { computePriority, type Reproducibility, type Severity } from "./priority.ts";
import { normalizeTitle } from "./text.ts";
import { transitionTimestamps } from "./issue-state-machine.ts";
import { bestEffortEnqueue, criticalAlertReasons, notificationDedupeKey, safeExcerpt } from "./notifications.ts";
import { bestEffortEnqueueAndDispatch, type DispatchOptions } from "./notification-dispatch.ts";
import { criticalPayload } from "./notification-reconciliation.ts";
import type { Row, Store } from "./db.ts";

const SEVERITY_ORDER: Severity[] = ["low", "medium", "high", "critical"];
const REPRO_ORDER: Reproducibility[] = ["unknown", "likely", "confirmed"];

function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const e = error as { code?: string; constraint_name?: string };
  return e?.code === "23505" && (!constraint || e.constraint_name === constraint);
}

/** Inserts an issue with a fresh public code, retrying on the (project_id, public_code) constraint. */
async function insertIssueWithCode(store: Store, values: Row): Promise<Row> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      return await store.transaction((tx) => tx.insert("issues", { ...values, public_code: randomIssueCode() }));
    } catch (error) {
      if (!isUniqueViolation(error, "issues_project_id_public_code_key")) throw error;
    }
  }
  throw new Error("Unable to allocate a unique issue code");
}

export async function createIssueForSubmission(
  store: Store,
  submission: Row,
  status: "unreviewed" | "open" = "unreviewed",
  dispatchGate: DispatchOptions | null = null,
): Promise<Row> {
  return await store.transaction(async (tx) => {
    // Serialize issue creation per submission; issue_reports.submission_id is unique as a backstop.
    await tx.lock("feedback_submissions", submission.id);
    const existing = await tx.first("issue_reports", { submission_id: submission.id });
    if (existing) return (await tx.get("issues", existing.issue_id))!;

    const seenAt = submission.created_at ?? new Date().toISOString();
    const issue = await insertIssueWithCode(tx, {
      project_id: submission.project_id,
      title: (submission.ai_summary ?? normalizeTitle(submission.description)).slice(0, 300),
      description: submission.description,
      category: submission.ai_category ?? "other",
      product_area: submission.ai_product_area ?? "General",
      severity: submission.ai_severity ?? "medium",
      reproducibility: submission.ai_reproducibility ?? "unknown",
      core_workflow_blocked: submission.ai_core_workflow_blocked === true,
      priority_score: 0,
      priority_explanation: [],
      status,
      resolution_confirmation_status: "not_requested",
      first_seen_at: seenAt,
      last_seen_at: seenAt,
    });
    await tx.insert("issue_reports", {
      project_id: submission.project_id, issue_id: issue.id, submission_id: submission.id,
      grouping_method: "manual_initial", review_status: "accepted", similarity_score: 0,
      matching_reasons: [], conflicting_evidence: [], threshold_version: "duplicate-thresholds-v1",
    });
    return await recalculateIssue(tx, issue.id, { dispatchGate });
  });
}

/**
 * Recomputes an issue's aggregates from its accepted reports. Runs under a row lock so
 * concurrent recalculations cannot interleave.
 */
export async function recalculateIssue(
  store: Store,
  issueId: string,
  options: { reopened?: boolean; dispatchGate?: DispatchOptions | null } = {},
): Promise<Row> {
  return await store.transaction(async (tx) => {
    const issue = await tx.lock("issues", issueId);
    if (!issue) throw new Error("Issue not found");
    const submissions = await tx.sql`
      select s.* from public.issue_reports r join public.feedback_submissions s on s.id = r.submission_id
      where r.issue_id = ${issueId} and r.review_status = 'accepted' order by s.created_at` as Row[];
    if (submissions.length === 0) {
      return await tx.update("issues", issueId, { report_count: 0, affected_user_count: 0, priority_score: 0, priority_explanation: [] });
    }

    const severity = submissions.reduce((current: Severity, row: Row) => {
      const next = (row.ai_severity ?? issue.severity ?? "medium") as Severity;
      return SEVERITY_ORDER.indexOf(next) > SEVERITY_ORDER.indexOf(current) ? next : current;
    }, "low");
    const reproducibility = submissions.reduce((current: Reproducibility, row: Row) => {
      const next = (row.ai_reproducibility ?? "unknown") as Reproducibility;
      return REPRO_ORDER.indexOf(next) > REPRO_ORDER.indexOf(current) ? next : current;
    }, "unknown");
    const timestamps = submissions.map((row) => row.created_at as string).sort();
    const lastSeenAt = timestamps[timestamps.length - 1];
    const blocked = submissions.some((row: Row) => row.ai_core_workflow_blocked === true);
    const result = computePriority({
      severity,
      reportCount: submissions.length,
      reproducibility,
      reportTimestamps: timestamps,
      lastSeenAt,
      coreWorkflowBlocked: blocked,
      reopened: issue.was_reopened === true || issue.status === "reopened",
    });
    const affected = new Set(submissions.map((row: Row) => row.reporter_email_hash || `anonymous:${row.id}`)).size;
    let updated = await tx.update("issues", issueId, {
      severity,
      reproducibility,
      core_workflow_blocked: blocked,
      priority_score: result.score,
      priority_explanation: result.explanation,
      report_count: submissions.length,
      affected_user_count: affected,
      first_seen_at: timestamps[0],
      last_seen_at: lastSeenAt,
    });
    if ((issue.priority_score ?? 0) !== result.score) {
      await tx.insert("activity_events", {
        project_id: issue.project_id, issue_id: issue.id,
        event_type: "priority_changed", actor_type: "system", actor_id: "system",
        internal_message: `Priority recalculated from ${issue.priority_score ?? 0} to ${result.score}.`,
        metadata: { previousScore: issue.priority_score ?? 0, score: result.score, explanation: result.explanation },
      });
    }
    const alertReasons = criticalAlertReasons(issue, updated, options.reopened === true);
    if (alertReasons.length) updated = await recordCriticalAlert(tx, updated, alertReasons.join("; "), options.dispatchGate ?? null);
    return updated;
  });
}

export async function recordCriticalAlert(
  store: Store,
  issue: Row,
  reason: string,
  dispatchGate: DispatchOptions | null = null,
): Promise<Row> {
  return await store.transaction(async (tx) => {
    const nowIso = new Date().toISOString();
    const version = Number(issue.critical_alert_version ?? 0) + 1;
    const updated = await tx.update("issues", issue.id, { critical_alert_version: version, last_critical_alert_at: nowIso });
    const event = await tx.insert("activity_events", {
      project_id: issue.project_id, issue_id: issue.id, event_type: "issue_critical_alert",
      actor_type: "system", actor_id: "system", internal_message: "A critical owner alert condition was detected.",
      metadata: { criticalAlertVersion: version, reason: safeExcerpt(reason, 300) },
    });
    const project = await tx.get("projects", issue.project_id);
    if (project) {
      const input = {
        project, issue: updated, templateKey: "owner_critical_issue" as const, recipientType: "owner" as const,
        dedupeKey: notificationDedupeKey("critical", [issue.id, String(version)]), activityEventId: event.id,
        payload: criticalPayload(project, updated, reason),
      };
      if (dispatchGate) await bestEffortEnqueueAndDispatch(tx, input, dispatchGate);
      else await bestEffortEnqueue(tx, input);
    }
    return updated;
  });
}

export async function moveSubmission(
  store: Store,
  submissionId: string,
  targetIssueId: string,
  groupingMethod: "automatic" | "manual",
  evidence?: { confidence?: number; matchingReasons?: string[]; conflictingEvidence?: string[] },
  dispatchGate: DispatchOptions | null = null,
): Promise<string[]> {
  return await store.transaction(async (tx) => {
    const target = await tx.get("issues", targetIssueId);
    const submission = await tx.get("feedback_submissions", submissionId);
    if (!target || !submission || target.project_id !== submission.project_id) {
      throw new Error("The report and target issue must belong to the same project");
    }
    const existing = await tx.find("issue_reports", { submission_id: submissionId });
    const impacted = new Set<string>(existing.map((link) => link.issue_id as string));
    const linkValues = {
      issue_id: targetIssueId, review_status: "accepted", grouping_method: groupingMethod,
      similarity_score: evidence?.confidence ?? null, matching_reasons: evidence?.matchingReasons ?? [],
      conflicting_evidence: evidence?.conflictingEvidence ?? [], threshold_version: "duplicate-thresholds-v1",
    };
    // A report has exactly one live link (unique submission_id), so moving it is an update.
    if (existing[0]) await tx.update("issue_reports", existing[0].id, linkValues);
    else await tx.insert("issue_reports", { project_id: target.project_id, submission_id: submissionId, ...linkValues });
    impacted.add(targetIssueId);
    // Lock in a stable order to avoid deadlocks between concurrent moves.
    for (const id of [...impacted].sort()) await recalculateIssue(tx, id, { dispatchGate });
    return [...impacted];
  });
}

/**
 * A new report matched an issue after it was resolved: the fix did not hold. Reopens the
 * issue through the state machine, counts the regression and recalculates priority with
 * the reopened signal. A no-op unless the issue is currently resolved.
 */
export async function reopenForRegression(
  store: Store,
  issueId: string,
  submissionId: string,
  evidence: { confidence: number },
  dispatchGate: DispatchOptions | null = null,
): Promise<{ issue: Row; reopened: boolean }> {
  return await store.transaction(async (tx) => {
    const issue = await tx.lock("issues", issueId);
    if (!issue) throw new Error("Issue not found");
    if (issue.status !== "resolved") return { issue, reopened: false };
    const nowIso = new Date().toISOString();
    const reason = "A new report matched this issue after it was resolved.";
    await tx.update("issues", issueId, {
      ...transitionTimestamps("resolved", "reopened", nowIso, issue),
      status_reason: reason,
      regression_count: Number(issue.regression_count ?? 0) + 1,
      last_regression_at: nowIso,
    });
    await tx.insert("activity_events", {
      project_id: issue.project_id, issue_id: issueId, submission_id: submissionId,
      event_type: "regression_detected", actor_type: "system", actor_id: "system",
      internal_message: `${reason} Reopened automatically at ${Math.round(evidence.confidence * 100)}% match confidence.`,
      metadata: { confidence: evidence.confidence, resolvedAt: issue.resolved_at, regressionCount: Number(issue.regression_count ?? 0) + 1 },
    });
    await tx.insert("activity_events", {
      project_id: issue.project_id, issue_id: issueId,
      event_type: "issue_reopened", actor_type: "system", actor_id: "system",
      internal_message: "Status changed from resolved to reopened.",
      metadata: { fromStatus: "resolved", toStatus: "reopened", regression: true },
    });
    const updated = await recalculateIssue(tx, issueId, { reopened: true, dispatchGate });
    return { issue: updated, reopened: true };
  });
}
