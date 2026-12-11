import { z } from "../_shared/deps.ts";
import { enforceRateLimit, RATE_LIMITS } from "../_shared/abuse.ts";
import { MAX_ATTACHMENTS } from "../_shared/attachment-security.ts";
import { acceptReport } from "../_shared/intake.ts";
import { fail, json, parseJson, type Handler } from "../_shared/runtime.ts";

export const submissionSchema = z.object({
  projectSlug: z.string().min(1).max(64),
  submissionKey: z.string().uuid(),
  type: z.enum(["bug", "feature", "general"]),
  description: z.string().trim().min(1).max(5000),
  expectedBehavior: z.string().max(5000).optional(),
  reproductionSteps: z.string().max(5000).optional(),
  pageUrl: z.string().max(2000).optional(),
  reporterEmail: z.string().email().max(320).optional(),
  emailUpdatesEnabled: z.boolean().optional(),
  browserName: z.string().max(120).optional(),
  browserVersion: z.string().max(120).optional(),
  operatingSystem: z.string().max(120).optional(),
  deviceType: z.string().max(80).optional(),
  screenWidth: z.number().int().min(0).max(20000).optional(),
  screenHeight: z.number().int().min(0).max(20000).optional(),
  viewportWidth: z.number().int().min(0).max(20000).optional(),
  viewportHeight: z.number().int().min(0).max(20000).optional(),
  contextIncluded: z.boolean().optional(),
  attachmentIds: z.array(z.string().uuid()).max(MAX_ATTACHMENTS).default([]),
  /** "widget" when the form was opened from the embeddable widget. */
  channel: z.enum(["public_form", "widget"]).optional(),
  // Honeypot: real users never fill this hidden field.
  website: z.string().optional(),
});

export const handler: Handler = async (req, deps) => {
  const client = await deps.clientKey?.(req) ?? null;
  await enforceRateLimit(deps.store, RATE_LIMITS.submitPerClient, client);
  const input = await parseJson(req, submissionSchema, "Invalid submission payload");
  await enforceRateLimit(deps.store, RATE_LIMITS.submitPerProject, input.projectSlug);
  // Honeypot tripped: pretend success without creating anything.
  if (input.website && input.website.trim() !== "") return json({ success: true, duplicate: true, processingCompleted: false });

  const { store } = deps;
  const project = await store.first("projects", { slug: input.projectSlug });
  if (!project || project.is_active === false) return fail("Project not found or not accepting reports", 404);
  if (project.allow_anonymous === false) return fail("This project is not accepting anonymous feedback", 403);
  if (!(project.feedback_types_enabled ?? []).includes(input.type)) return fail("This feedback type is not enabled", 400);

  return await acceptReport(deps, project, input, input.channel ?? "public_form");
};
