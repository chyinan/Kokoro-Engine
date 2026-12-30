import { useState } from "react";
import { useTranslation } from "react-i18next";
import { clsx } from "clsx";
import { toIpcJson } from "@/lib/kokoro-bridge";
import { MAX_TEMPLATE_BYTES, parseVoiceTemplate, type VoiceTemplate, type VoiceTemplateSource } from "@/lib/voice-template.mjs";
import type { ProviderConfigData } from "@/core/types/mod";
import { inputClasses, labelClasses } from "../../styles/settings-primitives";

export function connectionTemplate(provider?: ProviderConfigData): VoiceTemplate | undefined {
    if (provider?.provider_type !== "template_wav") return;
    try {
        return parseVoiceTemplate(JSON.stringify(provider.extra.template));
    } catch {
        return;
    }
}

export function createTemplateConnection(
    template: VoiceTemplate, existing: readonly ProviderConfigData[],
): ProviderConfigData {
    let id: string;
    do {
        id = "template:" + crypto.randomUUID();
    } while (existing.some(provider => provider.id === id));
    return { id, provider_type: "template_wav", enabled: false, extra: { template: toIpcJson(template), voice: {} } };
}

export function templateDisplayLabel(provider: ProviderConfigData): string {
    const template = connectionTemplate(provider);
    return template ? `${template.id}@${template.revision} · ${provider.id.slice(-6)}` : provider.id;
}

export function TemplateImporter({ onImport }: { onImport: (template: VoiceTemplate) => void }) {
    const { t } = useTranslation();
    const [source, setSource] = useState("");
    const [invalid, setInvalid] = useState(false);
    return (
        <div className="space-y-2">
            <textarea
                aria-label={t("settings.tts.templates.json")}
                placeholder={t("settings.tts.templates.json")}
                className={clsx(inputClasses, "font-mono text-xs")}
                rows={4}
                maxLength={MAX_TEMPLATE_BYTES}
                value={source}
                onChange={event => { setSource(event.target.value); setInvalid(false); }}
            />
            <button
                type="button"
                disabled={!source.trim()}
                className="px-3 py-2 text-xs border border-[var(--color-border)] rounded hover:border-[var(--color-accent)] disabled:opacity-50"
                onClick={() => {
                    let template: VoiceTemplate;
                    try { template = parseVoiceTemplate(source); }
                    catch { setInvalid(true); return; }
                    onImport(template);
                    setSource("");
                    setInvalid(false);
                }}
            >{t("settings.tts.templates.import")}</button>
            {invalid && <p role="alert" className="text-xs text-[var(--color-error)]">{t("settings.tts.templates.invalid")}</p>}
            <p className="text-[10px] text-[var(--color-text-muted)]">{t("settings.tts.templates.import_hint")}</p>
        </div>
    );
}

export function TemplateTtsConnectionFields({ provider, onUpdate }: {
    provider: ProviderConfigData;
    onUpdate: (patch: Partial<ProviderConfigData>) => void;
}) {
    const { t } = useTranslation();
    const template = connectionTemplate(provider);
    if (!template) return <p role="alert">{t("settings.tts.templates.invalid")}</p>;
    const sources = Object.values(template.bindings);
    const localVoice = provider.extra.voice;
    const voice = localVoice && typeof localVoice === "object" && !Array.isArray(localVoice) ? localVoice : {};
    const textField = (key: string, value: string | null | undefined, onChange: (value: string) => void, placeholder?: string) => (
        <label className={labelClasses} key={key}>
            {t(key)}
            <input aria-label={t(key)} type="text" className={clsx(inputClasses, "font-mono text-xs mt-1")}
                value={value ?? ""} onChange={event => onChange(event.target.value)} placeholder={placeholder} />
        </label>
    );
    const localField = (source: VoiceTemplateSource, field: string, label: string) => sources.includes(source) &&
        textField("settings.tts.templates." + label, typeof voice[field] === "string" ? voice[field] : "",
            value => onUpdate({ extra: { ...provider.extra, voice: { ...voice, [field]: value } } }));
    return (
        <>
            <p className="text-xs">{template.id} · {template.revision} · POST {template.path}</p>
            {template.driver === "http-json-pcm-s16le@1" && (
                <p className="text-xs">PCM S16LE · {template.pcm.sample_rate} Hz · {template.pcm.channels} ch</p>
            )}
            <details className="text-xs">
                <summary>{t("settings.tts.templates.inspect")}</summary>
                <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(template, null, 2)}</pre>
            </details>
            {textField("settings.tts.fields.server_url", provider.base_url, base_url => onUpdate({ base_url }), "http://127.0.0.1:5000")}
            <p className="text-[10px] text-[var(--color-text-muted)]">{t("settings.tts.templates.origin_hint")}</p>
            {sources.includes("connection.model") && textField("settings.tts.fields.model_id", provider.model, model => onUpdate({ model }))}
            {sources.includes("voice.id") && textField("settings.tts.templates.default_voice", provider.default_voice,
                default_voice => onUpdate({ default_voice }))}
            {localField("voice.language", "language", "language")}
            {localField("voice.server_asset", "server_asset", "server_asset")}
            {localField("voice.server_asset", "server_asset_revision", "server_asset_revision")}
            {localField("voice.reference_text", "reference_text", "reference_text")}
            {localField("voice.reference_language", "reference_language", "reference_language")}
        </>
    );
}
