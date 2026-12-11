import { z } from "../_shared/deps.ts";
import { validateDigestSettings } from "../_shared/notifications.ts";
import { fail, json, parseJson, requireOwnedProject, requireUser, type Handler } from "../_shared/runtime.ts";

const schema = z.object({
  projectId: z.string().uuid(), notificationDeliveryEnabled: z.boolean(), criticalAlertsEnabled: z.boolean(),
  ownerReplyAlertsEnabled: z.boolean(), reporterStatusEmailsEnabled: z.boolean(), dailyDigestEnabled: z.boolean(),
  dailyDigestIncludeEmpty: z.boolean(), digestTimezone: z.string().min(1).max(120), digestHourLocal: z.number().int().min(0).max(23),
  weeklyReportEnabled: z.boolean().optional(),
});

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const input = await parseJson(req, schema, "Invalid notification settings");
  const validation = validateDigestSettings(input.digestTimezone, input.digestHourLocal);
  if (validation) return fail(validation, 400);
  const project = await requireOwnedProject(deps.store, owner, input.projectId);
  const patch: Record<string, unknown> = {
    notification_delivery_enabled: input.notificationDeliveryEnabled,
    critical_alerts_enabled: input.criticalAlertsEnabled,
    owner_reply_alerts_enabled: input.ownerReplyAlertsEnabled,
    reporter_status_emails_enabled: input.reporterStatusEmailsEnabled,
    daily_digest_enabled: input.dailyDigestEnabled,
    daily_digest_include_empty: input.dailyDigestIncludeEmpty,
    digest_timezone: input.digestTimezone,
    digest_hour_local: input.digestHourLocal,
  };
  if (input.weeklyReportEnabled !== undefined) patch.weekly_report_enabled = input.weeklyReportEnabled;
  return json({ success: true, project: await deps.store.update("projects", project.id, patch) });
};
