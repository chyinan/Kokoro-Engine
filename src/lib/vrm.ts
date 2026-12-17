import { convertFileSrc } from "@tauri-apps/api/core";

export { deleteVrmModel, importVrmModel, listVrmModels, type VrmModelInfo } from "./kokoro-bridge";

/** The native handler serves only content-addressed models in the local library. */
export function vrmModelUrl(id: string): string {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid VRM model ID");
  return convertFileSrc(id, "vrm");
}
