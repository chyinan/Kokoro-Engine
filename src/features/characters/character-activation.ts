// pattern: Imperative Shell

import type {
  CharacterActivationToken,
  CommittedCharacterRuntime,
} from "@/lib/kokoro-bridge";

import {
  isConventionalLoopbackTtsEndpoint,
  resolveFrontendRuntimeProfile,
  snapshotFrontendRuntime,
  type FrontendRuntimeState,
} from "./character-runtime-profile";

export type LocalTtsPresetProbe = {
  readonly endpoint: string;
  readonly available: boolean;
};

export type CharacterActivationDependencies = {
  readonly beforeCharacterActivation?: (characterId: string) => Promise<void>;
  readonly prepareCharacterActivation: (
    characterId: string,
    options?: Readonly<{ allowLocalPreset: boolean }>,
  ) => Promise<CharacterActivationToken>;
  readonly commitCharacterActivation: (
    token: Readonly<CharacterActivationToken>,
  ) => Promise<CommittedCharacterRuntime>;
  readonly getCommittedCharacterRuntime: () => Promise<CommittedCharacterRuntime | null>;
  readonly readFrontendRuntime: () => FrontendRuntimeState;
  readonly applyFrontendRuntime: (
    runtime: Readonly<FrontendRuntimeState>,
  ) => Promise<void>;
  readonly restoreFrontendRuntime: (
    snapshot: Readonly<FrontendRuntimeState>,
  ) => Promise<void>;
  readonly writeRuntimeCache: (runtime: Readonly<CommittedCharacterRuntime>) => void;
  readonly dispatchRuntimeChanged: (runtime: Readonly<CommittedCharacterRuntime>) => void;
  readonly probeLocalTtsPreset: (endpoint: string) => Promise<boolean>;
  readonly presentLocalTtsPresetProbe: (probe: Readonly<LocalTtsPresetProbe>) => Promise<void> | void;
  readonly confirmLocalTtsPresetSave: (
    probe: Readonly<LocalTtsPresetProbe>,
  ) => Promise<boolean>;
  readonly saveConfirmedLocalTtsPreset: (
    token: Readonly<CharacterActivationToken>,
  ) => Promise<void>;
};

export type CharacterActivationService = {
  readonly activateCharacter: (characterId: string) => Promise<SuccessfulCharacterActivation>;
  readonly recoverCommittedRuntime: () => Promise<CommittedCharacterRuntime | null>;
};

export type SuccessfulCharacterActivation = CommittedCharacterRuntime & {
  readonly recommendations: CharacterActivationToken["recommendations"];
};

function writeCacheBestEffort(
  dependencies: Readonly<CharacterActivationDependencies>,
  committed: Readonly<CommittedCharacterRuntime>,
): void {
  try {
    dependencies.writeRuntimeCache(committed);
  } catch (error) {
    console.warn("[CharacterActivation] failed to write runtime cache", error);
  }
}

async function handleLocalPreset(
  dependencies: Readonly<CharacterActivationDependencies>,
  token: Readonly<CharacterActivationToken>,
): Promise<CharacterActivationToken> {
  const tts = token.resolved_runtime.tts;
  if (tts.mode !== "local_preset_confirmation") return token;

  const endpoint = tts.endpoint;
  if (typeof endpoint !== "string" || !isConventionalLoopbackTtsEndpoint(endpoint)) {
    throw new Error("invalid local TTS preset endpoint");
  }

  let available = false;
  try {
    available = await dependencies.probeLocalTtsPreset(endpoint);
  } catch {
    // A probe transport error is an unavailable preset, not an activation error.
    available = false;
  }
  const probe = { endpoint, available };
  // The app dialog no longer blocks the whole webview. The activation queue
  // owns in-app requests, but another window can commit while we await input.
  const requireCurrentActivation = async () => {
    const committed = await dependencies.getCommittedCharacterRuntime();
    if (committed && committed.revision >= token.revision) {
      throw new Error("stale activation token; prepare activation again");
    }
  };
  await dependencies.presentLocalTtsPresetProbe(probe);
  await requireCurrentActivation();
  const isConfirmed = probe.available
    ? await dependencies.confirmLocalTtsPresetSave(probe)
    : false;
  if (probe.available) await requireCurrentActivation();
  if (isConfirmed) {
    await dependencies.saveConfirmedLocalTtsPreset(token);
    const resolved = await dependencies.prepareCharacterActivation(
      token.resolved_runtime.character_id,
      { allowLocalPreset: true },
    );
    if (resolved.resolved_runtime.tts.mode === "local_preset_confirmation") {
      throw new Error("local TTS preset was not resolved after confirmation");
    }
    return resolved;
  }
  return dependencies.prepareCharacterActivation(
    token.resolved_runtime.character_id,
    { allowLocalPreset: false },
  );
}

/**
 * Creates the sole frontend character-activation transaction owner. Calls are
 * serialized so prepared revisions reach the backend in the same order.
 */
export function createCharacterActivationService(
  dependencies: Readonly<CharacterActivationDependencies>,
): CharacterActivationService {
  let queue: Promise<void> = Promise.resolve();
  let currentRevision = 0;

  function serialize<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    const result = queue.then(operation, operation);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function activateNow(characterId: string): Promise<SuccessfulCharacterActivation> {
    // True selection changes keep their cancellation rule even with no chat UI.
    // Recovery does not call this intent hook and never cancels an active turn.
    await dependencies.beforeCharacterActivation?.(characterId);
    let token = await dependencies.prepareCharacterActivation(characterId);
    currentRevision = Math.max(currentRevision, token.revision);
    const snapshot = snapshotFrontendRuntime(dependencies.readFrontendRuntime());

    try {
      token = await handleLocalPreset(dependencies, token);
      currentRevision = Math.max(currentRevision, token.revision);
      const nextRuntime = resolveFrontendRuntimeProfile(token.resolved_runtime, snapshot);
      await dependencies.applyFrontendRuntime(nextRuntime);
      const committed = await dependencies.commitCharacterActivation(token);
      currentRevision = Math.max(currentRevision, committed.revision);
      const successful = { ...committed, recommendations: token.recommendations };
      writeCacheBestEffort(dependencies, successful);
      dependencies.dispatchRuntimeChanged(successful);
      return successful;
    } catch (error) {
      if (token.revision === currentRevision) {
        try {
          const authoritative = await dependencies.getCommittedCharacterRuntime();
          if (authoritative) {
            const current = snapshotFrontendRuntime(dependencies.readFrontendRuntime());
            const recovered = resolveFrontendRuntimeProfile(authoritative.runtime, current);
            await dependencies.applyFrontendRuntime(recovered);
            currentRevision = Math.max(currentRevision, authoritative.revision);
            writeCacheBestEffort(dependencies, authoritative);
            dependencies.dispatchRuntimeChanged(authoritative);
          } else {
            await dependencies.restoreFrontendRuntime(snapshot);
          }
        } catch {
          await dependencies.restoreFrontendRuntime(snapshot);
        }
      }
      throw error;
    }
  }

  async function recoverNow(): Promise<CommittedCharacterRuntime | null> {
    const committed = await dependencies.getCommittedCharacterRuntime();
    if (committed === null) return null;

    const current = snapshotFrontendRuntime(dependencies.readFrontendRuntime());
    const recovered = resolveFrontendRuntimeProfile(committed.runtime, current);
    await dependencies.applyFrontendRuntime(recovered);
    currentRevision = Math.max(currentRevision, committed.revision);
    writeCacheBestEffort(dependencies, committed);
    dependencies.dispatchRuntimeChanged(committed);
    return committed;
  }

  return {
    activateCharacter(characterId: string): Promise<SuccessfulCharacterActivation> {
      return serialize(() => activateNow(characterId));
    },
    recoverCommittedRuntime(): Promise<CommittedCharacterRuntime | null> {
      return serialize(recoverNow);
    },
  };
}
