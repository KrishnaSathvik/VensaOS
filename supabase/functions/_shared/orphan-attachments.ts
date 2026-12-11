import type { Row } from "./db.ts";

/** Draft uploads never attached to a submission become orphans after a grace period. */
export function identifyOrphanAttachments(attachments: Row[], submissions: Row[], now = new Date(), graceMs = 24 * 60 * 60_000): Row[] {
  const submissionIds = new Set(submissions.map((row) => row.id));
  return attachments.filter((row) => row.upload_status !== "deleted" &&
    !(row.submission_id && submissionIds.has(row.submission_id)) &&
    Date.parse(row.created_at ?? "") <= now.getTime() - graceMs);
}

export function logicalAttachmentDeletionPatch(): Row {
  return { upload_status: "deleted", storage_path: null };
}
