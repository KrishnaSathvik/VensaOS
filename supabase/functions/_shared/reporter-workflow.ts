import { accessGrantIsExpired } from "./attachment-security.ts";
import { sha256Hex } from "./crypto.ts";
import type { Row, Store } from "./db.ts";

export async function loadTrackingContext(store: Store, token: string): Promise<{ grant: Row; submission: Row; issue: Row }> {
  if (typeof token !== "string" || token.length < 16 || token.length > 200) throw new TrackingAccessError("Invalid or unknown tracking link", 404);
  const tokenHash = await sha256Hex(token);
  const grant = await store.first("reporter_access", { token_hash: tokenHash });
  if (!grant) throw new TrackingAccessError("Invalid or unknown tracking link", 404);
  if (grant.revoked_at) throw new TrackingAccessError("This tracking link has been revoked", 410);
  if (accessGrantIsExpired(grant.expires_at)) throw new TrackingAccessError("This tracking link has expired", 410);
  const submission = await store.get("feedback_submissions", grant.submission_id);
  if (!submission || submission.project_id !== grant.project_id) throw new TrackingAccessError("Report not found", 404);
  const link = await store.first("issue_reports", { submission_id: submission.id });
  if (!link || link.review_status === "rejected") throw new TrackingAccessError("Issue is still processing", 409);
  const issue = await store.get("issues", link.issue_id);
  if (!issue || issue.project_id !== submission.project_id) throw new TrackingAccessError("Issue not found", 404);
  return { grant, submission, issue };
}

export class TrackingAccessError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export function publicMessagesForSubmission(messages: Row[], submissionId: string): Row[] {
  return messages
    .filter((message) => message.submission_id === submissionId && message.visibility === "public")
    .sort((a, b) => `${a.created_at ?? ""}`.localeCompare(`${b.created_at ?? ""}`));
}

export function senderLabel(senderType: string): "Product team" | "You" | "System" {
  return senderType === "owner" ? "Product team" : senderType === "reporter" ? "You" : "System";
}

export function validateDuplicateTarget(issue: Row, target: Row | null | undefined): string | null {
  if (!target || target.project_id !== issue.project_id) return "The canonical issue must exist in the same project";
  if (target.id === issue.id) return "An issue cannot duplicate itself";
  if (target.status === "duplicate") return "Choose the canonical issue rather than another duplicate";
  return null;
}

export function ownerOwnsProject(ownerId: string | null | undefined, project: Row | null | undefined): boolean {
  return !!ownerId && !!project && project.owner_id === ownerId;
}

export function findIdempotentMessage(messages: Row[], submissionId: string, idempotencyKey: string): Row | undefined {
  return messages.find((message) => message.submission_id === submissionId && message.idempotency_key === idempotencyKey);
}

export function followUpAttachmentBelongsToReporter(attachment: Row | null | undefined, submissionId: string, idempotencyKey: string): boolean {
  return !!attachment && attachment.submission_id === submissionId && attachment.submission_key === idempotencyKey &&
    attachment.upload_status === "completed" && !attachment.reporter_message_id;
}

export function followUpNextStatus(status: string, resolvedFollowUpType?: "general" | "not_fixed"): string {
  if (status === "needs_info") return "open";
  if (status === "resolved" && resolvedFollowUpType === "not_fixed") return "reopened";
  return status;
}

export function resolutionConfirmationPatch(choice: "fixed" | "not_fixed", nowIso: string): Row {
  return choice === "fixed" ? {
    resolution_confirmation_status: "confirmed", resolution_confirmed_at: nowIso, last_reporter_activity_at: nowIso,
  } : {
    status: "reopened", resolution_confirmation_status: "not_fixed", reopened_at: nowIso,
    was_reopened: true, last_reporter_activity_at: nowIso,
  };
}
