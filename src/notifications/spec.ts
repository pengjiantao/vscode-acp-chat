import { z } from "zod";

function notificationText(maxLength: number) {
  return z
    .string()
    .transform((text) => text.replace(/[\x00-\x1f\x7f]/g, " ").trim())
    .pipe(z.string().min(1))
    .transform((text) => text.slice(0, maxLength).trimEnd());
}

export const DesktopNotificationInputSchema = z.object({
  title: notificationText(100),
  message: notificationText(500),
  force: z.boolean().default(false),
});

export type DesktopNotificationInput = z.input<
  typeof DesktopNotificationInputSchema
>;

// Defines the result type; trusted handler return values are not parsed at runtime.
export const DesktopNotificationResultSchema = z.discriminatedUnion("success", [
  z.object({
    success: z.literal(true),
    data: z.enum(["sent", "skipped"]),
  }),
  z.object({
    success: z.literal(false),
    error: z.object({
      code: z.enum(["INVALID_INPUT", "NOTIFICATION_FAILED"]),
      message: z.string(),
    }),
  }),
]);

export type DesktopNotificationResult = z.infer<
  typeof DesktopNotificationResultSchema
>;

export interface DesktopNotificationSpec {
  execute(input: DesktopNotificationInput): Promise<DesktopNotificationResult>;
}
