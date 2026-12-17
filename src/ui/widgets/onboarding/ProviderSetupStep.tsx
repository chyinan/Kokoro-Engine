// pattern: Imperative Shell

import { useEffect, useMemo, useRef, useState } from "react";
import { connectionHint, uniqueModels, validEndpoint } from "@/features/onboarding/connection-feedback";
import { Check, RefreshCw, RotateCcw, Save, Wifi } from "lucide-react";
import { useTranslation } from "react-i18next";
import { clsx } from "clsx";
import {
    OPENAI_COMPATIBLE_PRESETS,
    normalizeProviderSetup,
    type ProviderSetup,
    type SupportedProviderType,
} from "../../../features/onboarding/provider-setup";
import type { LlmConnectionTestResult } from "../../../lib/kokoro-bridge";
import { inputClasses, labelClasses } from "../../styles/settings-primitives";

export type ProviderSetupStepProps = Readonly<{
    setup: ProviderSetup;
    onChange: (setup: ProviderSetup) => void;
    isTesting?: boolean;
    isSaving?: boolean;
    connectionResult?: LlmConnectionTestResult | null;
    onDiscoverModels?: () => Promise<readonly string[]>;
    onTestConnection?: () => Promise<void> | void;
    onSave?: () => Promise<void> | void;
}>;

function requiresApiKey(setup: Readonly<ProviderSetup>): boolean {
    if (setup.providerType === "ollama" || setup.providerType === "llama_cpp" || setup.providerType === "codex_runtime") return false;
    const preset = OPENAI_COMPATIBLE_PRESETS.find((candidate) => candidate.id === setup.presetId);
    return preset?.requiresApiKey ?? true;
}

/** Compact provider setup used by onboarding; advanced generation controls stay in Settings. */
export function ProviderSetupStep({
    setup,
    onChange,
    isTesting = false,
    isSaving = false,
    connectionResult = null,
    onDiscoverModels,
    onTestConnection,
    onSave,
}: ProviderSetupStepProps) {
    const { t } = useTranslation();
    const normalized = useMemo(() => normalizeProviderSetup(setup), [setup]);
    const keyRequired = requiresApiKey(normalized);
    const [discoveredModels, setDiscoveredModels] = useState<readonly string[]>([]);
    const [status, setStatus] = useState<"discovering" | "discovery-error" | "save-error" | null>(null);
    const isDiscovering = status === "discovering";
    const request = useRef(0);
    const [hint, setHint] = useState<string>();
    const managed = setup.providerType === "codex_runtime";
    const canDiscover = ["openai", "openai_responses", "ollama"].includes(setup.providerType);
    const invalid = !managed && !validEndpoint(setup.endpoint);
    const needsKey = keyRequired && !normalized.apiKey;
    const missingModel = !managed && setup.providerType !== "llama_cpp" && !setup.model.trim();
    const blocked = invalid || needsKey || missingModel;

    // Editing the connection or saving a manually entered model supersedes discovery.
    useEffect(() => {
        setDiscoveredModels([]);
        setStatus(null);
        return () => { request.current++; };
    }, [setup.providerType, setup.endpoint, setup.apiKey]);

    const discover = async () => {
        if (!onDiscoverModels) return;
        const current = ++request.current;
        setHint(undefined);
        setStatus("discovering");
        try {
            const models = await onDiscoverModels();
            if (current !== request.current) return;
            const choices = uniqueModels(models);
            setDiscoveredModels(choices);
            if (!choices.length) setHint("empty");
            setStatus(choices.length ? null : "discovery-error");
        } catch (error) {
            if (current !== request.current) return;
            setHint(connectionHint(error));
            setStatus("discovery-error");
        }
    };

    const save = async () => {
        if (!onSave) return;
        request.current++;
        setStatus(null);
        try {
            await onSave();
        } catch (error) {
            setHint(connectionHint(error));
            setStatus("save-error");
        }
    };

    const error = hint && (status === "discovery-error" || status === "save-error") ? t(`connectionHelp.${hint}`) : status === "discovery-error"
        ? t("onboarding.workflow.errors.model_discovery", {
            defaultValue: "We couldn't discover models from this provider. Check the endpoint and key, then retry.",
        })
        : status === "save-error" && t("onboarding.workflow.errors.provider_save", {
            defaultValue: "We couldn't save this provider. Check the endpoint, model, and key, then retry.",
        });

    const presetOptions = useMemo(
        () => [
            { id: "", label: t("onboarding.workflow.provider.custom", { defaultValue: "Custom endpoint" }) },
            ...OPENAI_COMPATIBLE_PRESETS.map((preset) => ({ id: preset.id, label: preset.label })),
        ],
        [t],
    );

    const update = (updates: Partial<ProviderSetup>): void => {
        // Keep the editable fields as typed. Discovery, testing, and saving
        // normalize their request; doing so here prevents clearing defaults or
        // typing the first slash of a new URL.
        if (error) setStatus(null);
        onChange({ ...setup, ...updates });
    };

    const handlePresetChange = (presetId: string): void => {
        const selected = OPENAI_COMPATIBLE_PRESETS.find((preset) => preset.id === presetId);
        if (!selected) {
            update({ presetId: null });
            return;
        }
        update({
            apiKey: selected.baseUrl === normalized.endpoint ? setup.apiKey : null,
            presetId: selected.id,
            providerType: selected.providerType,
            endpoint: selected.baseUrl,
            model: selected.model,
        });
    };

    const handleProviderTypeChange = (providerType: SupportedProviderType): void => {
        const preset = providerType === "openai" ? OPENAI_COMPATIBLE_PRESETS[0] : null;
        onChange(normalizeProviderSetup({ providerType, presetId: preset?.id ?? null, endpoint: "", model: "", apiKey: null }));
    };

    return (
        <fieldset disabled={isSaving} className="space-y-4" data-onboarding-id="provider-setup">
            <div>
                <label className={labelClasses} htmlFor="onboarding-provider-type">
                    {t("onboarding.workflow.provider.provider_type", { defaultValue: "Provider" })}
                </label>
                <select
                    id="onboarding-provider-type"
                    value={normalized.providerType}
                    onChange={(event) => handleProviderTypeChange(event.target.value as SupportedProviderType)}
                    className={clsx(inputClasses, "font-mono")}
                >
                    <option value="openai">{t("onboarding.workflow.provider.openai", { defaultValue: "OpenAI-Compatible" })}</option>
                    <option value="openai_responses">OpenAI Responses</option>
                    <option value="anthropic">Anthropic</option>
                    <option value="llama_cpp">llama.cpp</option>
                    {managed && <option value="codex_runtime">Codex Runtime</option>}
                    <option value="ollama">{t("onboarding.workflow.provider.ollama", { defaultValue: "Ollama (local)" })}</option>
                </select>
                {!managed && <p className="mt-1.5 text-xs leading-5 text-[var(--color-text-muted)]">
                    {t(normalized.providerType === "openai" ? "connectionHelp.preset" : keyRequired ? "connectionHelp.key" : "connectionHelp.local")}
                </p>}
            </div>

            {normalized.providerType === "openai" && (
                <div>
                    <label className={labelClasses} htmlFor="onboarding-provider-preset">
                        {t("onboarding.workflow.provider.preset", { defaultValue: "Preset" })}
                    </label>
                    <select
                        id="onboarding-provider-preset"
                        value={normalized.presetId ?? ""}
                        onChange={(event) => handlePresetChange(event.target.value)}
                        className={clsx(inputClasses, "font-mono")}
                    >
                        {presetOptions.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
                    </select>
                </div>
            )}

            {!managed && <div>
                <label className={labelClasses} htmlFor="onboarding-provider-endpoint">
                    {t("onboarding.workflow.provider.endpoint", { defaultValue: "Endpoint" })}
                </label>
                <input
                    aria-invalid={invalid}
                    id="onboarding-provider-endpoint"
                    type="url"
                    value={setup.endpoint}
                    onChange={(event) => update({ endpoint: event.target.value, presetId: null })}
                    className={clsx(inputClasses, "font-mono")}
                    placeholder={normalized.endpoint}
                    required
                />
            </div>}

            {keyRequired && (
                <div>
                    <label className={labelClasses} htmlFor="onboarding-provider-key">
                        {t("onboarding.workflow.provider.api_key", { defaultValue: "API key" })}
                    </label>
                    <input
                        id="onboarding-provider-key"
                        type="password"
                        value={setup.apiKey ?? ""}
                        onChange={(event) => update({ apiKey: event.target.value })}
                        className={clsx(inputClasses, "font-mono")}
                        autoComplete="off"
                        required
                    />
                </div>
            )}

            <div>
                <div className="flex items-center justify-between gap-2">
                    <label className={labelClasses} htmlFor="onboarding-provider-model">
                        {t("onboarding.workflow.provider.model", { defaultValue: "Model" })}
                    </label>
                    {canDiscover && <button
                        type="button"
                        data-onboarding-action="discover-models"
                        onClick={discover}
                        disabled={!onDiscoverModels || isDiscovering || invalid || needsKey}
                        className="inline-flex items-center gap-1 text-[10px] uppercase tracking-wider text-[var(--color-accent)] hover:underline disabled:opacity-50"
                    >
                        <RefreshCw size={11} className={isDiscovering ? "animate-spin" : ""} />
                        {isDiscovering
                            ? t("onboarding.workflow.provider.discovering", { defaultValue: "Discovering" })
                            : t("onboarding.workflow.provider.discover", { defaultValue: "Discover models" })}
                    </button>}
                </div>
                <input
                    id="onboarding-provider-model"
                    type="text"
                    value={setup.model}
                    placeholder={normalized.model}
                    onChange={(event) => update({ model: event.target.value })}
                    className={clsx(inputClasses, "font-mono")}
                    required={missingModel}
                />
                {discoveredModels.length > 0 && <select aria-label={t("connectionHelp.pick")}
                    value={discoveredModels.includes(setup.model) ? setup.model : ""}
                    className={clsx(inputClasses, "mt-2")} onChange={e => update({ model: e.target.value })}>
                    <option value="" disabled>{t("connectionHelp.pick")} ({discoveredModels.length})</option>
                    {discoveredModels.map(model => <option key={model} value={model}>{model}</option>)}
                </select>}
            </div>

            {!error && blocked && <p role="status" className="text-xs text-[var(--color-text-muted)]">
                {t(invalid ? "connectionHelp.address" : needsKey ? "connectionHelp.key" : "connectionHelp.pick")}
            </p>}
            {error && <p role="alert" className="rounded-lg bg-red-400/10 px-3 py-2 text-xs text-red-300">{error}</p>}
            {connectionResult && (
                <p className="flex items-center gap-2 rounded-lg bg-emerald-400/10 px-3 py-2 text-xs text-emerald-300" role="status">
                    <Check size={13} />
                    {t("onboarding.workflow.provider.test_success", {
                        defaultValue: "Connection test passed",
                        count: connectionResult.tested_targets.length,
                    })}
                </p>
            )}

            <div className="grid grid-flow-col gap-2 border-t border-[var(--color-border)] pt-3">
                {onTestConnection && <button
                    type="button"
                    data-onboarding-action="test-connection"
                    onClick={onTestConnection}
                    disabled={!onTestConnection || isTesting || isSaving || blocked}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--color-border)] px-3 py-2 text-xs text-[var(--color-text-main)] transition-colors hover:border-[var(--color-accent)] disabled:opacity-50"
                >
                    <Wifi size={12} />
                    {isTesting ? t("onboarding.workflow.provider.testing", { defaultValue: "Testing" }) : t("onboarding.workflow.provider.test", { defaultValue: "Test connection" })}
                </button>}
                <button
                    type="button"
                    data-onboarding-action="save-provider"
                    onClick={save}
                    disabled={!onSave || isSaving || isTesting || blocked}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--color-accent)] bg-[var(--color-accent)]/10 px-3 py-2 text-xs text-[var(--color-accent)] transition-colors hover:bg-[var(--color-accent)]/20 disabled:opacity-50"
                >
                    <Save size={12} />
                    {isSaving ? t("onboarding.workflow.provider.saving", { defaultValue: "Saving" }) : t("onboarding.workflow.provider.save", { defaultValue: "Save provider" })}
                </button>
            </div>
            {error && (
                <button type="button" data-onboarding-action="retry-provider"
                    onClick={status === "discovery-error" ? discover : save}
                    className="inline-flex items-center gap-2 rounded-xl border border-[var(--color-border)] px-4 py-2 text-xs font-semibold uppercase tracking-[0.13em] text-[var(--color-text-secondary)] transition hover:border-[var(--color-border-accent)] disabled:opacity-50">
                    <RotateCcw size={13} aria-hidden="true" />
                    {t("onboarding.workflow.retry", { defaultValue: "Retry" })}
                </button>
            )}
        </fieldset>
    );
}
