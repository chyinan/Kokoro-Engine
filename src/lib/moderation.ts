import { distribution } from "./distribution";

export type ModerationCode = "content_blocked" | "image_moderation_unavailable" | "text_moderation_unavailable";

/** Normalize command errors and journal snapshots without echoing their payload. */
export function moderationCode(error: unknown): ModerationCode | undefined {
  if (!distribution.restrictExplicitContent) return;
  const record = error && typeof error === "object" ? error : null;
  const code = record && "error_code" in record ? record.error_code
    : record && "code" in record ? record.code : null;
  // A turn's message is the *user's input*. Only inspect its error field.
  const reason = record && "error" in record ? record.error
    : record && "message" in record ? record.message : error;
  if (typeof reason === "string") {
    const token = reason.slice(Math.max(reason.lastIndexOf(":"), reason.lastIndexOf("：")) + 1).trim().toLowerCase();
    if (token === "content_blocked" || token === "image_moderation_unavailable" || token === "text_moderation_unavailable") return token;
  }
  if (code === "ContentBlocked" || code === "CONTENT_BLOCKED") return "content_blocked";
}

export function moderationMessage(error: unknown, translate: (key: string) => string): string | undefined {
  const code = moderationCode(error);
  return code ? translate(`chat.errors.${code}`) : undefined;
}
