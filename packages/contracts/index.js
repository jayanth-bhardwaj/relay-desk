import { z } from "zod";
export const priority = z.enum(["P1", "P2", "P3", "P4"]);
export const role = z.enum(["customer", "agent", "manager", "owner"]);
export const body = z.string().trim().min(1).max(8000);
export const ticket = z.strictObject({
  priority,
  title: z.string().trim().min(1).max(160),
  body,
  team_id: z.uuid(),
});
export const message = z.strictObject({
  body,
  visibility: z.enum(["public", "internal"]),
  request_input: z.boolean().default(false),
});
export const patch = z.union([
  z.strictObject({ priority }),
  z.strictObject({ assignee_id: z.uuid().nullable() }),
]);
export const durations = z.strictObject({
  reply: z.int().positive().max(31536000),
  resolution: z.int().positive().max(31536000),
});
export const member = z.strictObject({
  role,
  team_id: z.uuid().nullable().optional(),
});
export const manager = (r) => ["owner", "manager"].includes(r);
export const canReopen = (resolved, time) =>
  time - new Date(resolved).getTime() < 48 * 3600000;
