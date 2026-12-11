export const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 5;

/**
 * Private signed URLs remain valid for 45 minutes.
 *
 * This is long enough to reuse one access grant during a normal owner or
 * reporter session while keeping private-file access temporary.
 *
 * Backend functions return expiresAt using this same value, and clients refresh
 * the cached grant shortly before that timestamp.
 */
export const SIGNED_URL_TTL_SECONDS = 45 * 60;

/** Refresh cached signed URLs this far before wall-clock expiry. */
export const ATTACHMENT_ACCESS_STALE_MARGIN_MS = 60_000;

export interface AttachmentLike {
  id?: string;
  project_id: string;
  owner_id: string;
  submission_id: string | null;
  submission_key?: string;
  attachment_key?: string;
  upload_status: string;
}

export function validateAttachmentFile(file: { type: string; size: number }): string | null {
  if (!ALLOWED_IMAGE_MIME_TYPES.has(file.type)) return "Only PNG, JPEG, and WebP screenshots are supported";
  if (file.size <= 0) return "The screenshot is empty";
  if (file.size > MAX_ATTACHMENT_BYTES) return "Each screenshot must be 10 MB or smaller";
  return null;
}

export function ownerCanAccessAttachment(
  ownerId: string | null | undefined,
  attachment: AttachmentLike | null | undefined,
  project: { id?: string; owner_id?: string } | null | undefined,
): boolean {
  return !!ownerId && !!attachment && !!project &&
    attachment.upload_status === "completed" &&
    attachment.project_id === project.id &&
    ownerId === project.owner_id;
}

export function reporterCanAccessAttachment(
  grant: { submission_id: string } | null | undefined,
  attachment: AttachmentLike | null | undefined,
): boolean {
  return !!grant && !!attachment && attachment.upload_status === "completed" &&
    !!attachment.submission_id && attachment.submission_id === grant.submission_id;
}

export function canAssociateAttachment(
  projectId: string,
  submissionKey: string,
  attachment: AttachmentLike,
): boolean {
  return attachment.project_id === projectId &&
    attachment.submission_key === submissionKey &&
    attachment.upload_status === "completed";
}

export function accessGrantIsExpired(expiresAt: string | null | undefined, now = Date.now()): boolean {
  return !!expiresAt && new Date(expiresAt).getTime() < now;
}

export function attachmentAccessRemainingFreshMs(expiresAt: string, now = Date.now()): number {
  return Math.max(0, new Date(expiresAt).getTime() - ATTACHMENT_ACCESS_STALE_MARGIN_MS - now);
}

export function isAttachmentAccessStale(expiresAt: string, now = Date.now()): boolean {
  return attachmentAccessRemainingFreshMs(expiresAt, now) <= 0;
}

/** Detects the real image type from file bytes; declared MIME types are not trusted. */
export function sniffImageType(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}
