import { z } from "../_shared/deps.ts";
import { dispatchNotificationDelivery } from "../_shared/notification-dispatch.ts";
import { dispatchGate, fail, json, parseJson, requireUser, type Handler } from "../_shared/runtime.ts";

const schema = z.object({ deliveryId: z.string().uuid() });

export const handler: Handler = async (req, deps) => {
  const owner = await requireUser(req, deps);
  const { deliveryId } = await parseJson(req, schema, "Invalid delivery request");
  const delivery = await deps.store.get("notification_deliveries", deliveryId);
  if (!delivery || delivery.owner_id !== owner) return fail("Delivery not found", 404);
  const updated = await dispatchNotificationDelivery(deps.store, deliveryId, dispatchGate(deps));
  return json({ success: true, status: updated.status });
};
