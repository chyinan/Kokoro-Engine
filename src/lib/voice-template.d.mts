export const MAX_TEMPLATE_BYTES: number;
export type VoiceTemplateSource = "utterance.text" | "connection.model" | "voice.id" | "voice.language"
    | "voice.server_asset" | "voice.reference_text" | "voice.reference_language";
interface VoiceTemplateBase {
    schema_version: 1; id: string; revision: string; path: string;
    bindings: Record<string, VoiceTemplateSource>; fixed?: Record<string, string | number | boolean>;
}
export type VoiceTemplate = VoiceTemplateBase & (
    | { driver: "http-json-wav@1"; pcm?: never }
    | { driver: "http-json-pcm-s16le@1"; pcm: { sample_rate: number; channels: 1 | 2 } }
);
export function parseVoiceTemplate(text: string): VoiceTemplate;
