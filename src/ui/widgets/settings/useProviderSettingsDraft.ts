// pattern: Imperative Shell

import { useEffect, useRef, useState } from "react";
import {
    APP_SETTING_KEYS, dispatchRuntimeSettingsChanged, readBooleanSetting, writeBooleanSetting,
} from "@/lib/app-settings";
import {
    saveImageGenConfig, saveLlmConfig, saveVisionConfig,
    type ImageGenSystemConfig, type LlmConfig, type VisionConfig,
} from "@/lib/kokoro-bridge";
import { isImageGenConfigDirty, isLlmConfigDirty, isVisionConfigDirty } from "../settings-dirty-check";

export interface ProviderSettingsProps {
    isOpen: boolean;
    llmConfig?: LlmConfig;
    onLlmConfigSaved?: (config: LlmConfig) => void;
    visionConfig?: VisionConfig;
    onVisionConfigChange?: (config: VisionConfig) => void;
    imageGenConfig?: ImageGenSystemConfig;
}

// Preloaded provider settings remain editable until Save. Each domain advances
// its own baseline only after its backend write succeeds.
export function useProviderSettingsDraft({
    isOpen, llmConfig, onLlmConfigSaved, visionConfig, onVisionConfigChange, imageGenConfig,
}: ProviderSettingsProps) {
    const latestLlm = useRef<LlmConfig | null>(llmConfig ?? null);
    const savedLlm = useRef<LlmConfig | null>(null);
    const saveLlmDraft = useRef<(() => Promise<void>) | null>(null);
    const [vision, setVision] = useState<VisionConfig | null>(visionConfig ?? null);
    const savedVision = useRef<VisionConfig | null>(null);
    const [visionEnabled, setVisionEnabled] = useState(() =>
        readBooleanSetting(APP_SETTING_KEYS.visionEnabled, false)
    );
    const savedVisionEnabled = useRef(visionEnabled);
    const [imageGen, setImageGen] = useState<ImageGenSystemConfig | null>(imageGenConfig ?? null);
    const savedImageGen = useRef(imageGen);

    useEffect(() => {
        if (!isOpen) return;
        savedLlm.current = llmConfig ?? null;
        latestLlm.current = savedLlm.current;
        savedVision.current = visionConfig ?? null;
        setVision(savedVision.current);
        savedVisionEnabled.current = readBooleanSetting(APP_SETTING_KEYS.visionEnabled, false);
        setVisionEnabled(savedVisionEnabled.current);
        setImageGen(savedImageGen.current);
    }, [isOpen]);

    // The image config can finish loading after the first open. Subsequent
    // opens use the successful local save rather than the startup snapshot.
    useEffect(() => {
        if (imageGenConfig === undefined) return;
        savedImageGen.current = imageGenConfig;
        setImageGen(imageGenConfig);
    }, [imageGenConfig]);

    const saveVision = async () => {
        const enabledChanged = visionEnabled !== savedVisionEnabled.current;
        const configChanged = isVisionConfigDirty(savedVision.current, vision);
        if (configChanged && vision) {
            await saveVisionConfig(vision);
            localStorage.setItem("kokoro_vision_config", JSON.stringify(vision));
            savedVision.current = { ...vision };
            onVisionConfigChange?.(vision);
            window.dispatchEvent(new Event("kokoro-vision-settings-changed"));
        }
        if (enabledChanged) {
            writeBooleanSetting(APP_SETTING_KEYS.visionEnabled, visionEnabled);
            savedVisionEnabled.current = visionEnabled;
        }
        if (enabledChanged || configChanged) dispatchRuntimeSettingsChanged("vision");
    };

    const saveImageGen = async () => {
        const previous = savedImageGen.current;
        if (!imageGen || !isImageGenConfigDirty(previous, imageGen)) return;
        await saveImageGenConfig(imageGen);
        if (savedImageGen.current === previous) {
            // On a concurrent reopen advance only an unchanged draft.
            const committed = { ...imageGen };
            savedImageGen.current = committed;
            setImageGen(current => current === previous ? committed : current);
        }
    };

    const saveLlm = async () => {
        const config = latestLlm.current;
        if (!config || !isLlmConfigDirty(savedLlm.current, config)) return;
        if (saveLlmDraft.current) {
            await saveLlmDraft.current();
            return;
        }
        await saveLlmConfig(config);
        savedLlm.current = config;
        onLlmConfigSaved?.(config);
    };

    const reset = () => {
        latestLlm.current = savedLlm.current;
        setImageGen(savedImageGen.current);
        setVisionEnabled(savedVisionEnabled.current);
        setVision(savedVision.current);
        if (savedVision.current) onVisionConfigChange?.(savedVision.current);
    };

    const apiProps = {
        visionEnabled,
        onVisionEnabledChange: setVisionEnabled,
        initialConfig: llmConfig ?? null,
        registerDraftSave: (save: () => Promise<void>) => {
            saveLlmDraft.current = save;
            return () => {
                if (saveLlmDraft.current === save) saveLlmDraft.current = null;
            };
        },
        onConfigSaved: (config: LlmConfig) => {
            savedLlm.current = config;
            latestLlm.current = config;
            onLlmConfigSaved?.(config);
        },
        onConfigChange: (config: LlmConfig) => { latestLlm.current = config; },
    };
    const visionProps = { initialConfig: vision, committedConfig: savedVision.current, onConfigChange: setVision };
    const imageGenProps = imageGen && { config: imageGen, onChange: setImageGen };

    return { apiProps, visionProps, imageGenProps, saveVision, saveImageGen, saveLlm, reset };
}
