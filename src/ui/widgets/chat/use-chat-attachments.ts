import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { APP_SETTING_KEYS, readBooleanSetting, readJsonSetting } from "@/lib/app-settings";
import { uploadVisionImage } from "@/lib/kokoro-bridge";
import { moderationMessage } from "@/lib/moderation";
import type { CharacterImageDraftContext, UseCharacterChatDraftResult } from "./use-character-draft";

function cameraSetting() {
  return readJsonSetting<{ camera_enabled?: boolean }>(APP_SETTING_KEYS.visionConfig, {}).camera_enabled === true;
}

export function useChatAttachments(activeCharacterId: string, draft: UseCharacterChatDraftResult) {
  const { t } = useTranslation();
  const { getImageDraftContext, appendPendingImage, clearDraftImages, setPendingImages } = draft;
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const dragCounterRef = useRef(0);
  const [visionEnabled, setVisionEnabled] = useState(() =>
    readBooleanSetting(APP_SETTING_KEYS.visionEnabled, false)
  );
  const [cameraEnabled, setCameraEnabled] = useState(cameraSetting);
  const [uploads, setUploads] = useState<CharacterImageDraftContext[]>([]);
  const isUploading = uploads.some(upload => upload.characterId === activeCharacterId);
  const [uploadError, setUploadError] = useState<string | null>(null);
  useLayoutEffect(() => { setUploadError(null); }, [activeCharacterId]);

  // Sync vision state when localStorage changes (from Settings panel)
  useEffect(() => {
    const checkVision = () => {
      const nextVisionEnabled = readBooleanSetting(APP_SETTING_KEYS.visionEnabled, false);
      setVisionEnabled(nextVisionEnabled);
      if (!nextVisionEnabled) clearDraftImages();
      setCameraEnabled(cameraSetting());
    };
    window.addEventListener("kokoro-vision-settings-changed", checkVision);
    window.addEventListener("storage", checkVision);
    // Also poll on focus since Tauri doesn't fire storage events within same webview
    window.addEventListener("focus", checkVision);
    return () => {
      window.removeEventListener("kokoro-vision-settings-changed", checkVision);
      window.removeEventListener("storage", checkVision);
      window.removeEventListener("focus", checkVision);
    };
  }, [clearDraftImages]);

  // Each gesture has its own draft context, including overlapping pastes and drops.
  const uploadImages = useCallback(async (files: File[], pasted = false) => {
    const draft = getImageDraftContext();
    const fail = (message: string) => {
      if (getImageDraftContext().characterId === draft.characterId) setUploadError(message);
    };
    setUploadError(null);
    setUploads(pending => [...pending, draft]);
    try {
      for (const file of files) {
        if (file.size > 5 * 1024 * 1024) {
          fail(t("chat.errors.image_too_large"));
          continue;
        }
        if (!pasted && !file.type.startsWith("image/")) {
          fail(t("chat.errors.only_images"));
          continue;
        }
        try {
          const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
          const name = pasted ? `paste_${Date.now()}.png` : file.name;
          const url = await uploadVisionImage(bytes, name);
          if (!appendPendingImage(draft, url)) {
            fail(t("chat.errors.image_upload_cancelled", "图片上传已取消"));
          }
        } catch (err) {
          fail(moderationMessage(err, t) ?? (err instanceof Error ? err.message : t("chat.errors.upload_failed")));
        }
      }
    } finally {
      setUploads(pending => pending.filter(upload => upload !== draft));
    }
  }, [getImageDraftContext, appendPendingImage, t]);

  const handleImageSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Clear only this selection, not another character's later file choice.
    e.target.value = "";
    if (visionEnabled && file) void uploadImages([file]);
  };

  const removePendingImage = (index: number) => {
    setPendingImages(prev => prev.filter((_, i) => i !== index));
  };

  // ── Clipboard paste image ────────────────────────────────
  const handlePaste = (e: React.ClipboardEvent) => {
    if (!visionEnabled) return;
    const imageItem = Array.from(e.clipboardData.items).find(item => item.type.startsWith("image/"));
    if (!imageItem) return;
    e.preventDefault();
    const file = imageItem.getAsFile();
    if (file) void uploadImages([file], true);
  };

  // ── Drag and Drop image upload ──────────────────────────
  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current += 1;
    if (e.dataTransfer.types.includes("Files")) {
      setIsDraggingOver(true);
    }
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current -= 1;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setIsDraggingOver(false);
    }
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDraggingOver(false);

    if (!visionEnabled) {
      setUploadError(t("chat.errors.vision_disabled") ?? "Vision is not enabled");
      return;
    }

    const rawFiles = Array.from(e.dataTransfer.files);
    const files = rawFiles.filter(f => f.type.startsWith("image/"));
    if (files.length === 0) {
      if (rawFiles.length > 0) {
        setUploadError(t("chat.errors.only_images"));
      }
      return;
    }

    void uploadImages(files);
  }, [visionEnabled, t, uploadImages]);

  return {
    visionEnabled, cameraEnabled, isUploading, isDraggingOver,
    uploadError, dismissUploadError: () => setUploadError(null),
    handleImageSelect, handlePaste, removePendingImage,
    dropHandlers: {
      onDragEnter: handleDragEnter, onDragLeave: handleDragLeave,
      onDragOver: handleDragOver, onDrop: handleDrop,
    },
  };
}
