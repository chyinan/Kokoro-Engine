import { useTranslation } from "react-i18next";
import { useId } from "react";
import { clsx } from "clsx";
import { RefreshCw } from "lucide-react";
import { Select } from "@/components/ui/select";
import type { ProviderConfigData } from "@/core/types/mod";
import type { GptSovitsModels } from "@/lib/kokoro-bridge";
import { inputClasses, labelClasses } from "../../styles/settings-primitives";
import { SettingsSlider } from "./SettingsSlider";

const readExtraInputValue = (extra: Record<string, unknown> | undefined, key: string) => {
    const raw = extra?.[key];
    return typeof raw === "number" || typeof raw === "string" ? String(raw) : "";
};

const readExtraNumber = (extra: Record<string, unknown> | undefined, key: string, fallback: number) => {
    const raw = extra?.[key];
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string" && raw.trim()) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) return parsed;
    }
    return fallback;
};

const readExtraBool = (extra: Record<string, unknown> | undefined, key: string, fallback: boolean) => {
    const raw = extra?.[key];
    if (typeof raw === "boolean") return raw;
    if (typeof raw === "string") {
        const normalized = raw.trim().toLowerCase();
        if (["true", "1", "yes", "on"].includes(normalized)) return true;
        if (["false", "0", "no", "off"].includes(normalized)) return false;
    }
    return fallback;
};

const languages = [
    { value: "zh", label: "中文" },
    { value: "en", label: "English" },
    { value: "ja", label: "日本語" },
    { value: "ko", label: "한국어" },
    { value: "yue", label: "粵語" },
];
const sovitsLanguages = [...languages, { value: "auto", label: "Auto" }];
const omniVoiceLanguages = [{ value: "", label: "Auto" }, ...languages];

interface ReferenceVoiceProps {
    extra: ProviderConfigData["extra"];
    setExtra: (key: string, value: string | boolean | number | undefined) => void;
}

function ReferenceAudioFields({ extra, setExtra }: ReferenceVoiceProps) {
    const { t } = useTranslation();
    return (
        <>
            <div>
                <label className={labelClasses}>{t("settings.tts.fields.ref_audio.label")} <span className="text-red-400">*</span></label>
                <input
                    type="text"
                    value={readExtraInputValue(extra, "ref_audio_path")}
                    onChange={e => setExtra("ref_audio_path", e.target.value)}
                    placeholder="D:/path/to/reference.wav"
                    className={clsx(inputClasses, "font-mono text-xs")}
                />
                <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                    {t("settings.tts.fields.ref_audio.desc")}
                </p>
            </div>
            <div>
                <label className={labelClasses}>{t("settings.tts.fields.prompt_text.label")} <span className="text-[var(--color-text-muted)]">{t("settings.tts.fields.prompt_text.optional")}</span></label>
                <input
                    type="text"
                    value={readExtraInputValue(extra, "prompt_text")}
                    onChange={e => setExtra("prompt_text", e.target.value)}
                    placeholder={t("settings.tts.fields.prompt_text.placeholder")}
                    className={clsx(inputClasses, "text-xs")}
                />
            </div>
        </>
    );
}

interface GptSovitsFieldsProps extends ReferenceVoiceProps {
    providerId: string;
    models?: GptSovitsModels;
    onScan: () => void;
}

export function GptSovitsFields({ providerId, extra, setExtra, models, onScan }: GptSovitsFieldsProps) {
    const { t } = useTranslation();
    return (
        <>
            <ReferenceAudioFields extra={extra} setExtra={setExtra} />
            <div className="grid grid-cols-2 gap-3">
                {(["prompt_lang", "text_lang"] as const).map(key => (
                    <div key={key}>
                        <label className={labelClasses}>{t(`settings.tts.fields.${key}`)}</label>
                        <Select
                            value={readExtraInputValue(extra, key) || "zh"}
                            onChange={value => setExtra(key, value)}
                            options={sovitsLanguages}
                        />
                    </div>
                ))}
            </div>
            <div>
                <label className={labelClasses}>{t("settings.tts.fields.install_path.label")}</label>
                <div className="flex gap-2">
                    <input
                        type="text"
                        value={readExtraInputValue(extra, "install_path")}
                        onChange={e => setExtra("install_path", e.target.value)}
                        placeholder="D:/Software/GPT-SoVITS-1007-cu124"
                        className={clsx(inputClasses, "font-mono text-xs flex-1")}
                    />
                    <button
                        type="button"
                        onClick={onScan}
                        className="px-2 py-1 rounded text-xs bg-[var(--color-surface-2)] hover:bg-[var(--color-surface-3)] text-[var(--color-text-secondary)] transition-colors"
                        title="Scan for models"
                    >
                        <RefreshCw size={14} />
                    </button>
                </div>
                <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                    {t("settings.tts.fields.install_path.desc")}
                </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
                {([
                    { kind: "gpt", weights: models?.gpt_models, placeholder: "GPT_weights_v2Pro/xxx.ckpt" },
                    { kind: "sovits", weights: models?.sovits_models, placeholder: "SoVITS_weights_v2Pro/xxx.pth" },
                ] as const).map(({ kind, weights, placeholder }) => (
                    <div key={kind}>
                        <label className={labelClasses}>{t(`settings.tts.fields.${kind}_model`)}</label>
                        <input
                            type="text"
                            list={`${kind}-models-${providerId}`}
                            value={readExtraInputValue(extra, `${kind}_weights`)}
                            onChange={e => setExtra(`${kind}_weights`, e.target.value)}
                            placeholder={weights?.length ? t("settings.tts.fields.model_placeholder") : placeholder}
                            className={clsx(inputClasses, "font-mono text-xs")}
                        />
                        <datalist id={`${kind}-models-${providerId}`}>
                            {weights?.map(weight => <option key={weight} value={weight} />)}
                        </datalist>
                    </div>
                ))}
            </div>
            <p className="text-[10px] text-[var(--color-text-muted)] -mt-1">
                {t("settings.tts.fields.default_hint")}
            </p>
        </>
    );
}

export function OmniVoiceFields({ extra, setExtra }: ReferenceVoiceProps) {
    const { t } = useTranslation();
    const sliderGroupId = useId();
    const setNumber = (key: string, value: string) => setExtra(key, value === "" ? undefined : Number(value));
    return (
        <>
            <div>
                <label className={labelClasses}>{t("settings.tts.fields.project_path")}</label>
                <input
                    type="text"
                    value={readExtraInputValue(extra, "project_path")}
                    onChange={e => setExtra("project_path", e.target.value)}
                    placeholder="D:/path/to/OmniVoice"
                    className={clsx(inputClasses, "font-mono text-xs")}
                />
            </div>
            <div>
                <label className={labelClasses}>{t("settings.tts.fields.python_executable")}</label>
                <input
                    type="text"
                    value={readExtraInputValue(extra, "python_executable")}
                    onChange={e => setExtra("python_executable", e.target.value)}
                    placeholder="D:/path/to/OmniVoice/.venv/Scripts/python.exe"
                    className={clsx(inputClasses, "font-mono text-xs")}
                />
            </div>
            <ReferenceAudioFields extra={extra} setExtra={setExtra} />
            <div>
                <label className={labelClasses}>{t("settings.tts.fields.output_language")}</label>
                <Select
                    value={readExtraInputValue(extra, "language")}
                    onChange={value => setExtra("language", value || undefined)}
                    options={omniVoiceLanguages}
                />
            </div>
            <div className="space-y-3 pt-3 border-t border-[var(--color-border)]/60">
                <div className={clsx(labelClasses, "mb-0")}>
                    {t("settings.tts.fields.generation_settings")}
                </div>
                <div className="grid grid-cols-2 gap-3">
                    <div>
                        <label className={labelClasses}>{t("settings.tts.fields.speed_factor")}</label>
                        <input
                            type="number"
                            min="0.5"
                            max="1.5"
                            step="0.05"
                            value={readExtraInputValue(extra, "speed")}
                            onChange={e => setNumber("speed", e.target.value)}
                            placeholder="1.0"
                            className={clsx(inputClasses, "number-input-no-spinner font-mono text-xs")}
                        />
                    </div>
                    <div>
                        <label className={labelClasses}>{t("settings.tts.fields.duration_seconds")}</label>
                        <input
                            type="number"
                            min="0"
                            step="0.1"
                            value={readExtraInputValue(extra, "duration")}
                            onChange={e => setNumber("duration", e.target.value)}
                            placeholder="0"
                            className={clsx(inputClasses, "number-input-no-spinner font-mono text-xs")}
                        />
                    </div>
                </div>
                {[
                    { key: "num_step", label: t("settings.tts.fields.inference_steps"), min: 4, max: 64, step: 1, fallback: 32 },
                    { key: "guidance_scale", label: t("settings.tts.fields.guidance_scale"), min: 0, max: 4, step: 0.1, fallback: 2 },
                ].map(({ key, label, min, max, step, fallback }) => {
                    const bounds = { min, max, step, value: readExtraNumber(extra, key, fallback) };
                    const sliderId = sliderGroupId + "-" + key;
                    return (
                        <div key={key}>
                            <label htmlFor={sliderId} id={sliderId + "-label"} className={labelClasses}>{label}</label>
                            <div className="flex items-center gap-3">
                                <SettingsSlider
                                    id={sliderId}
                                    {...bounds}
                                    onChange={e => setNumber(key, e.target.value)}
                                    className="flex-1"
                                />
                                <input
                                    type="number" {...bounds}
                                    aria-labelledby={sliderId + "-label"}
                                    onChange={e => setNumber(key, e.target.value)}
                                    className={clsx(inputClasses, "number-input-no-spinner max-w-20 shrink-0 font-mono text-xs text-right")}
                                />
                            </div>
                        </div>
                    );
                })}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {(["denoise", "preprocess_prompt", "postprocess_output"] as const).map(key => (
                        <label key={key} className="flex items-center gap-2 text-xs text-[var(--color-text-secondary)]">
                            <input
                                type="checkbox"
                                checked={readExtraBool(extra, key, true)}
                                onChange={e => setExtra(key, e.target.checked)}
                                className="accent-[var(--color-accent)]"
                            />
                            <span>{t(`settings.tts.fields.${key}`)}</span>
                        </label>
                    ))}
                </div>
            </div>
        </>
    );
}
