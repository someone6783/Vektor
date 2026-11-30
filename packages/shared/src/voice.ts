import { z } from "zod";
import { sendMessageSchema } from "./workspace.js";

const phoneNumber = z
  .string()
  .trim()
  .regex(/^\+[1-9]\d{6,14}$/, "Use an international phone number, such as +61412345678.");
export const phoneSettingsSchema = z
  .object({
    accountSid: z
      .string()
      .trim()
      .regex(/^AC[a-f\d]{32}$/i, "Enter a Twilio Account SID."),
    from: phoneNumber,
    to: phoneNumber,
    publicOrigin: z
      .string()
      .trim()
      .max(500)
      .url()
      .refine((value) => {
        if (!URL.canParse(value)) return false;
        const url = new URL(value);
        return (
          url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          url.href === url.origin + "/"
        );
      }, "Enter the public HTTPS origin without a path or credentials.")
      .transform((value) => new URL(value).origin),
  })
  .strict();

export const phoneSettingsInputSchema = phoneSettingsSchema
  .extend({
    authToken: z
      .string()
      .trim()
      .regex(/^[a-f\d]{32}$/i, "Enter a Twilio Auth Token.")
      .optional(),
  })
  .strict();

export const phoneStatusSchema = z.object({
  settings: phoneSettingsSchema.nullable(),
  active: z.boolean(),
});

export const phoneCallInputSchema = sendMessageSchema
  .pick({ profileId: true, runner: true, model: true, reasoning: true })
  .strict();

export type PhoneSettingsInput = z.input<typeof phoneSettingsInputSchema>;
export type PhoneCallInput = z.infer<typeof phoneCallInputSchema>;

export function spokenText(markdown: string): string {
  const lines = [];
  let fence = "";
  for (const line of markdown.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = "";
    } else if (marker?.[1]) {
      fence = marker[1];
      lines.push("Code block.");
    } else {
      lines.push(line);
    }
  }
  return lines
    .join("\n")
    .replace(/!?\[([^[\]\n]+)\]\([^()\n]+\)/g, "$1")
    .replace(/^\s*(?:#{1,6}|[-*>])\s+/gm, "")
    .replace(/[`*_]/g, "")
    .replace(/https?:\/\/[^\s<>]+/g, "link")
    .replace(/\s+/g, " ")
    .trim();
}
