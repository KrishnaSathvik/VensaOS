import { z } from "../_shared/deps.ts";
import { enforceRateLimit, RATE_LIMITS } from "../_shared/abuse.ts";
import { sniffImageType, validateAttachmentFile } from "../_shared/attachment-security.ts";
import { loadTrackingContext } from "../_shared/reporter-workflow.ts";
import { fail, HttpError, json, type Handler } from "../_shared/runtime.ts";
import type { Row } from "../_shared/db.ts";

const common = z.object({
  attachmentKey: z.string().uuid(),
  source: z.enum(["browse", "paste", "camera", "library"]),
  width: z.number().int().min(0).max(30000).optional(),
  height: z.number().int().min(0).max(30000).optional(),
});
const metadataSchema = z.union([
  common.extend({ purpose: z.literal("initial_report").optional(), projectSlug: z.string().min(1).max(64), submissionKey: z.string().uuid() }),
  common.extend({ purpose: z.literal("reporter_follow_up"), token: z.string().min(1).max(200), followUpKey: z.string().uuid() }),
]);

const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

export const handler: Handler = async (req, deps) => {
  const { store, storage } = deps;
  const client = await deps.clientKey?.(req) ?? null;
  await enforceRateLimit(store, RATE_LIMITS.uploadPerClient, client);
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  const rawMetadata = form?.get("metadata");
  if (!(file instanceof File) || typeof rawMetadata !== "string") return fail("A screenshot and metadata are required", 400);
  let metadata: unknown;
  try { metadata = JSON.parse(rawMetadata); } catch { return fail("Invalid attachment metadata", 400); }
  const parsed = metadataSchema.safeParse(metadata);
  if (!parsed.success) return fail("Invalid attachment metadata", 400);
  const validationError = validateAttachmentFile(file);
  if (validationError) return fail(validationError, 400);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const detected = sniffImageType(bytes);
  if (!detected || detected !== file.type) return fail("Only PNG, JPEG, and WebP screenshots are supported", 400);

  let project: Row | null;
  let submissionId: string | null;
  let submissionKey: string;
  let purpose: "initial_report" | "reporter_follow_up";
  if ("token" in parsed.data) {
    const context = await loadTrackingContext(store, parsed.data.token);
    project = await store.get("projects", context.submission.project_id);
    submissionId = context.submission.id;
    submissionKey = parsed.data.followUpKey;
    purpose = "reporter_follow_up";
  } else {
    project = await store.first("projects", { slug: parsed.data.projectSlug });
    if (!project || project.is_active === false) return fail("Project not found or not accepting reports", 404);
    if (project.allow_anonymous === false) return fail("This project is not accepting anonymous feedback", 403);
    // Draft uploads stay unlinked until the report is submitted with the same key.
    submissionId = null;
    submissionKey = parsed.data.submissionKey;
    purpose = "initial_report";
  }
  if (!project) throw new HttpError(404, "Project not found");

  const key = { project_id: project.id, submission_key: submissionKey, attachment_key: parsed.data.attachmentKey };
  const existing = await store.first("feedback_attachments", key);
  if (existing?.upload_status === "completed") return json({ success: true, duplicate: true, attachmentId: existing.id });

  const path = `${project.id}/${submissionKey}/${parsed.data.attachmentKey}.${EXTENSIONS[detected]}`;
  const row = existing ?? await store.insertIfAbsent("feedback_attachments", {
    ...key, submission_id: submissionId, storage_path: path, file_name: file.name.slice(0, 255) || "screenshot",
    mime_type: detected, size_bytes: file.size, width: parsed.data.width, height: parsed.data.height,
    source: parsed.data.source, attachment_purpose: purpose, upload_status: "pending",
  }) ?? await store.first("feedback_attachments", key);
  if (!row) throw new Error("Attachment record could not be created");
  if (row.upload_status === "completed") return json({ success: true, duplicate: true, attachmentId: row.id });

  try {
    await storage.upload(path, new Blob([bytes], { type: detected }), detected);
  } catch (error) {
    await store.update("feedback_attachments", row.id, { upload_status: "failed" }).catch(() => undefined);
    throw error;
  }
  await store.update("feedback_attachments", row.id, { upload_status: "completed", storage_path: path });
  return json({ success: true, duplicate: false, attachmentId: row.id });
};
