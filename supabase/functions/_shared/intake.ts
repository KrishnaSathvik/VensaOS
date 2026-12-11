// Accepting a report: shared by the public form, the widget (same form) and the ingestion API.
import { canAssociateAttachment } from "./attachment-security.ts";
import { generateTrackingToken, sha256Hex } from "./crypto.ts";
import { processFeedbackSubmission } from "./feedback-processing.ts";
import { dispatchGate, fail, json, type Deps } from "./runtime.ts";
import type { Row, Store } from "./db.ts";

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type IntakeChannel = "public_form" | "widget" | "api";

export interface ReportInput {
  submissionKey: string;
  type: "bug" | "feature" | "general";
  description: string;
  expectedBehavior?: string;
  reproductionSteps?: string;
  pageUrl?: string;
  reporterEmail?: string;
  emailUpdatesEnabled?: boolean;
  browserName?: string;
  browserVersion?: string;
  operatingSystem?: string;
  deviceType?: string;
  screenWidth?: number;
  screenHeight?: number;
  viewportWidth?: number;
  viewportHeight?: number;
  contextIncluded?: boolean;
  attachmentIds: string[];
}

async function publicCode(store: Store, submissionId: string): Promise<string | null> {
  const [row] = await store.sql`select i.public_code from public.issue_reports r join public.issues i on i.id = r.issue_id
    where r.submission_id = ${submissionId}` as Row[];
  return row?.public_code ?? null;
}

/** Stores the report idempotently (by submission key), grants tracking access and processes it. */
export async function acceptReport(deps: Deps, project: Row, input: ReportInput, channel: IntakeChannel): Promise<Response> {
  const { store } = deps;
  const attachmentIds = [...new Set(input.attachmentIds)];
  if (attachmentIds.length !== input.attachmentIds.length) return fail("Duplicate attachment association", 400);
  const attachments = attachmentIds.length ? await store.find("feedback_attachments", { id: attachmentIds }) : [];
  if (attachments.length !== attachmentIds.length || attachments.some((item) => !canAssociateAttachment(project.id, input.submissionKey, item as any))) {
    return fail("Invalid attachment association", 400);
  }

  const reporterEmail = project.collect_reporter_email === false ? undefined : input.reporterEmail?.trim();
  const consent = !!reporterEmail && input.emailUpdatesEnabled === true;
  const rawToken = generateTrackingToken();

  // The submission, its attachments, tracking grant and receipt are committed together.
  const created = await store.transaction(async (tx) => {
    const submission = await tx.insertIfAbsent("feedback_submissions", {
      project_id: project.id,
      submission_key: input.submissionKey,
      type: input.type,
      description: input.description,
      expected_behavior: input.expectedBehavior,
      reproduction_steps: input.reproductionSteps,
      page_url: input.pageUrl,
      reporter_email: reporterEmail,
      reporter_email_hash: reporterEmail ? await sha256Hex(reporterEmail.toLowerCase()) : undefined,
      reporter_email_updates_enabled: consent,
      reporter_email_consent_at: consent ? new Date().toISOString() : undefined,
      browser_name: input.browserName,
      browser_version: input.browserVersion,
      operating_system: input.operatingSystem,
      device_type: input.deviceType,
      screen_width: input.screenWidth,
      screen_height: input.screenHeight,
      viewport_width: input.viewportWidth,
      viewport_height: input.viewportHeight,
      context_included: input.contextIncluded === true,
      processing_status: "pending",
      intake_channel: channel,
    });
    const target = submission ?? (await tx.first("feedback_submissions", { project_id: project.id, submission_key: input.submissionKey }))!;
    if (attachmentIds.length) {
      await tx.sql`update public.feedback_attachments set submission_id = ${target.id}, attachment_purpose = 'initial_report'
        where id in ${tx.sql(attachmentIds)} and (submission_id is null or submission_id = ${target.id})`;
    }
    if (!submission) return { submission: target, duplicate: true };
    await tx.insert("reporter_access", {
      project_id: project.id, submission_id: target.id, token_hash: await sha256Hex(rawToken),
      purpose: "initial_tracking", expires_at: new Date(Date.now() + TOKEN_TTL_MS).toISOString(), email_updates_enabled: consent,
    });
    await tx.insert("activity_events", {
      project_id: project.id, submission_id: target.id, event_type: "feedback_received",
      actor_type: "reporter", actor_id: "reporter", public_message: "Your feedback was received.",
    });
    return { submission: target, duplicate: false };
  });

  const submission = created.submission;
  if (created.duplicate) {
    // A retry with the same key never creates a second report or a second tracking link.
    if (submission.processing_status !== "completed") {
      await processFeedbackSubmission({ store, submissionId: submission.id, llm: deps.llm, embedder: deps.embedder, storage: deps.storage, trustedInline: true, dispatchGate: dispatchGate(deps) });
    }
    return json({
      success: true, duplicate: true, submissionRef: submission.id,
      publicCode: await publicCode(store, submission.id), trackingUrl: null,
      processingCompleted: (await store.get("feedback_submissions", submission.id))?.processing_status === "completed",
    });
  }

  const processed = await processFeedbackSubmission({
    store, submissionId: submission.id, llm: deps.llm, embedder: deps.embedder, storage: deps.storage, trustedInline: true, dispatchGate: dispatchGate(deps),
  });
  // Processing failures never erase the accepted report or expose internals.
  return json({
    success: true, duplicate: false, submissionRef: submission.id,
    publicCode: processed.success ? await publicCode(store, submission.id) : null,
    trackingToken: rawToken, trackingUrl: `/track/${rawToken}`,
    processingCompleted: processed.success,
    ...(processed.success ? { analysisMode: processed.analysisMode } : {}),
  });
}
