export const MAX_TEMPLATE_BYTES: number;
export type VoiceTemplateSource = "utterance.text" | "connection.model" | "voice.id" | "voice.language"
    | "voice.server_asset" | "voice.reference_text" | "voice.reference_language";
export interface VoiceTemplate {
    schema_version: 1; id: string; revision: string; driver: "http-json-wav@1"; path: string;
    bindings: Record<string, VoiceTemplateSource>; fixed?: Record<string, string | number | boolean>;
}
export function parseVoiceTemplate(text: string): VoiceTemplate;
