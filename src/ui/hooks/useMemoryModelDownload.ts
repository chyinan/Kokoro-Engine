import { useCallback, useEffect, useRef, useState } from "react";
import { createEventSubscriptions } from "@/lib/event-subscriptions";
import { MEMORY_MODEL_DIALOG_EVENT } from "@/lib/memory-model-gate";
import {
  downloadMemoryEmbeddingModel, getKokoroErrorMessage, getMemoryEmbeddingModelStatus,
  onMemoryEmbeddingModelProgress, type MemoryEmbeddingModelDownloadProgress, type MemoryEmbeddingModelStatus,
} from "@/lib/kokoro-bridge";

export function useMemoryModelDownload(promptDuringOnboarding: boolean) {
  const [memoryModelStatus, setMemoryModelStatus] = useState<MemoryEmbeddingModelStatus | null>(null);
  const [memoryModelProgress, setMemoryModelProgress] = useState<MemoryEmbeddingModelDownloadProgress | null>(null);
  const [memoryModelDialogOpen, setMemoryModelDialogOpen] = useState(false);
  const [memoryModelDownloading, setMemoryModelDownloading] = useState(false);
  const [memoryModelError, setMemoryModelError] = useState<string | null>(null);
  const memoryModelDownloadInFlightRef = useRef(false);

  const refreshMemoryModelStatus = useCallback(async () => {
    const status = await getMemoryEmbeddingModelStatus();
    setMemoryModelStatus(status);
    if (status.installed) {
      setMemoryModelError(null);
    }
    return status;
  }, []);

  const startMemoryModelDownload = useCallback(async () => {
    if (memoryModelDownloadInFlightRef.current) {
      return;
    }

    memoryModelDownloadInFlightRef.current = true;
    setMemoryModelDialogOpen(true);
    setMemoryModelDownloading(true);
    setMemoryModelError(null);
    setMemoryModelProgress({
      stage: "checking",
      message: "",
      current_file: "",
      file_index: 0,
      file_count: 0,
      downloaded_bytes: 0,
      total_bytes: null,
    });

    try {
      // The command verifies the model. A later file-presence check must not
      // turn a failed verification into a successful download.
      const status = await downloadMemoryEmbeddingModel();
      setMemoryModelStatus(status);
    } catch (error) {
      setMemoryModelError(getKokoroErrorMessage(error));
    } finally {
      memoryModelDownloadInFlightRef.current = false;
      setMemoryModelDownloading(false);
    }
  }, []);

  const openMemoryModelDialog = useCallback(async () => {
    setMemoryModelDialogOpen(true);

    try {
      const status = memoryModelStatus ?? await refreshMemoryModelStatus();
      if (!status.installed && !memoryModelDownloadInFlightRef.current && !memoryModelError) {
        void startMemoryModelDownload();
      }
    } catch (error) {
      setMemoryModelError(getKokoroErrorMessage(error));
    }
  }, [memoryModelError, memoryModelStatus, refreshMemoryModelStatus, startMemoryModelDownload]);

  useEffect(() => {
    refreshMemoryModelStatus().catch((err) => {
      console.error("[App] Failed to load memory model status:", err);
      setMemoryModelError(getKokoroErrorMessage(err));
    });
  }, [refreshMemoryModelStatus]);

  useEffect(() => {
    const subscriptions = createEventSubscriptions();
    subscriptions.listen(onMemoryEmbeddingModelProgress, progress => {
      if (memoryModelDownloadInFlightRef.current) setMemoryModelProgress(progress);
    });
    return subscriptions.dispose;
  }, []);

  useEffect(() => {
    if (promptDuringOnboarding && memoryModelStatus && !memoryModelStatus.installed) {
      void openMemoryModelDialog();
    }
  }, [memoryModelStatus, promptDuringOnboarding, openMemoryModelDialog]);

  useEffect(() => {
    const handleRequireDialog = () => {
      void openMemoryModelDialog();
    };

    window.addEventListener(MEMORY_MODEL_DIALOG_EVENT, handleRequireDialog);
    return () => window.removeEventListener(MEMORY_MODEL_DIALOG_EVENT, handleRequireDialog);
  }, [openMemoryModelDialog]);

  return {
    open: memoryModelDialogOpen,
    status: memoryModelStatus,
    progress: memoryModelProgress,
    downloading: memoryModelDownloading,
    error: memoryModelError,
    onClose: () => setMemoryModelDialogOpen(false),
    onDownload: () => {
      if (memoryModelStatus?.installed) setMemoryModelDialogOpen(false);
      else void startMemoryModelDownload();
    },
  };
}
