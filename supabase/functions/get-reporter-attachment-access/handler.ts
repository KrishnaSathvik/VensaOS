import { z } from "../_shared/deps.ts";
import { enforceRateLimit, RATE_LIMITS } from "../_shared/abuse.ts";
import { reporterCanAccessAttachment, SIGNED_URL_TTL_SECONDS } from "../_shared/attachment-security.ts";
import { loadTrackingContext } from "../_shared/reporter-workflow.ts";
import { fail, json, parseJson, type Handler } from "../_shared/runtime.ts";

const schema = z.object({ token: z.string().min(1).max(200), attachmentKey: z.string().min(1).max(100) });

export const handler: Handler = async (req, deps) => {
  const { store, storage } = deps;
  const client = await deps.clientKey?.(req) ?? null;
  await enforceRateLimit(store, RATE_LIMITS.trackingPerClient, client);
  const input = await parseJson(req, schema);
  const { grant } = await loadTrackingContext(store, input.token);
  const attachment = await store.first("feedback_attachments", { submission_id: grant.submission_id, attachment_key: input.attachmentKey });
  if (!attachment || !attachment.storage_path || !reporterCanAccessAttachment(grant as any, attachment as any)) return fail("Attachment unavailable", 404);
  const signedUrl = await storage.signedUrl(attachment.storage_path, SIGNED_URL_TTL_SECONDS);
  return json({ signedUrl, expiresAt: new Date(Date.now() + SIGNED_URL_TTL_SECONDS * 1000).toISOString() });
};
