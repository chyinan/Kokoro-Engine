// pattern: Functional Core

import type { CommittedCharacterRuntime } from "../lib/kokoro-bridge";
import { live2dLibraryModelSource } from "../features/live2d/live2d-model-url";

export type PetModelSource = "user" | "package" | "builtin";

export type PetModelSelection = {
  readonly modelPath: string;
  readonly source: PetModelSource;
};

/** A committed model wins; an explicit user model is the next fallback. */
export function selectPetModelSelection(
  committed: Readonly<CommittedCharacterRuntime> | null,
  fallback: string,
  userModel: string | null = null,
): PetModelSelection {
  const reference = committed?.runtime.live2d_model;
  if (reference?.source === "package") return { modelPath: reference.path, source: "package" };
  if (reference?.source === "library") return { modelPath: reference.model_id, source: live2dLibraryModelSource(reference.model_id) };
  if (userModel !== null) return { modelPath: userModel, source: live2dLibraryModelSource(userModel) };
  return { modelPath: fallback, source: "builtin" };
}

export function selectPetModelPath(
  committed: Readonly<CommittedCharacterRuntime> | null,
  fallback: string,
): string {
  return selectPetModelSelection(committed, fallback).modelPath;
}
