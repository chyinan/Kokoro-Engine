import { VRMLoaderPlugin, VRMUtils, type VRM } from "@pixiv/three-vrm";
import {
  Box3, LoadingManager, Mesh, ShaderMaterial, Texture, Vector3, type Object3D, type OrthographicCamera,
} from "three";
import { GLTFLoader, type GLTFParser } from "three/addons/loaders/GLTFLoader.js";
import { vrmModelUrl } from "@/lib/vrm";
import { DEFAULT_VRM_MODEL_ID } from "@/lib/generated/ipc";
import { reuseKokoroShadeSample, tuneKokoroLace } from "./vrm-lighting";
import type { AvatarDisplayMode } from "../avatar/AvatarStage";
import { clampAvatarY, type AvatarOffset } from "../avatar/avatar-position";

// MToon uniforms (including outlines) can point to the same decoded atlas.
// Keep only the compressed source for a one-time upgrade if the pet grows.
export async function compactPetTextures(vrm: VRM, parser: GLTFParser, signal: AbortSignal) {
  if (typeof createImageBitmap !== "function" || typeof ImageBitmap === "undefined") return;
  const groups = new Map<ImageBitmap, Set<Texture>>();
  for (const material of vrm.materials ?? []) {
    if (!(material instanceof ShaderMaterial)) continue;
    for (const { value } of Object.values(material.uniforms)) {
      if (!(value instanceof Texture) || !(value.image instanceof ImageBitmap)) continue;
      const image = value.image;
      if (image.width !== 2048 || image.height !== 2048) continue;
      if (!groups.has(image)) groups.set(image, new Set());
      groups.get(image)!.add(value);
    }
  }
  const upgrades: (() => Promise<void>)[] = [];
  for (const [image, textures] of groups) {
    if (signal.aborted) break;
    const index = parser.associations.get(textures.values().next().value!)?.textures;
    if (index === undefined) continue;
    const source = parser.json.images[parser.json.textures[index].source];
    if (source?.bufferView === undefined) continue;
    try {
      const blob = new Blob([await parser.getDependency("bufferView", source.bufferView)], { type: source.mimeType });
      const options: ImageBitmapOptions = { premultiplyAlpha: "none", colorSpaceConversion: "none" };
      const small = await createImageBitmap(blob, {
        ...options, resizeWidth: 1024, resizeHeight: 1024, resizeQuality: "high",
      });
      if (signal.aborted) { small.close(); break; }
      for (const texture of textures) texture.image = small;
      image.close();
      upgrades.push(async () => {
        const full = await createImageBitmap(blob, options);
        if (signal.aborted) { full.close(); return; }
        for (const texture of textures) {
          texture.dispose();
          texture.image = full;
          texture.needsUpdate = true;
        }
        small.close();
      });
    } catch {
      // Keep the original bitmap when the platform cannot resize this format.
    }
  }
  if (!upgrades.length) return;
  return () => {
    for (const upgrade of upgrades.splice(0)) void upgrade().catch(console.warn);
  };
}

export async function loadVrm(modelId: string, signal: AbortSignal, compact = false) {
  const response = await fetch(vrmModelUrl(modelId), { signal });
  if (!response.ok) throw new Error(`VRM request failed (${response.status})`);
  const bytes = await response.arrayBuffer();
  signal.throwIfAborted();
  const manager = new LoadingManager();
  // The model library accepts self-contained files. GLTFLoader creates blob
  // URLs for embedded images while decoding the binary buffer.
  manager.setURLModifier(url => {
    if (/^(blob:|data:)/i.test(url)) return url;
    throw new Error("VRM resources must be embedded");
  });
  const loader = new GLTFLoader(manager);
  loader.register(parser => new VRMLoaderPlugin(parser));
  const abort = () => manager.abort();
  signal.addEventListener("abort", abort);
  try {
    const gltf = await loader.parseAsync(bytes, "");
    const vrm: VRM | undefined = gltf.userData.vrm;
    if (!vrm || signal.aborted) {
      disposeVrmScene(gltf.scene);
      signal.throwIfAborted();
      throw new Error("Missing VRM humanoid");
    }
    VRMUtils.rotateVRM0(vrm);
    if (modelId === DEFAULT_VRM_MODEL_ID) {
      // Each face primitive references a subset of the full vertex and morph buffers.
      VRMUtils.removeUnnecessaryVertices(vrm.scene);
      reuseKokoroShadeSample(vrm);
      tuneKokoroLace(vrm);
    }
    // Rest-pose bounds don't account for later changes to the skeleton.
    vrm.scene.traverse(node => { node.frustumCulled = false; });
    const restoreTextures = compact && modelId === DEFAULT_VRM_MODEL_ID
      ? await compactPetTextures(vrm, gltf.parser, signal) : undefined;
    return { vrm, restoreTextures };
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function disposeVrmScene(root: Object3D) {
  // Textures can share a decoded ImageBitmap. Disposing a Three texture only
  // frees the GPU copy, so close each owned bitmap once as well.
  const bitmaps = new Set<ImageBitmap>();
  if (typeof ImageBitmap !== "undefined") {
    const collect = (value: unknown) => {
      if (value instanceof Texture && value.image instanceof ImageBitmap) bitmaps.add(value.image);
    };
    root.traverse(node => {
      if (!(node instanceof Mesh)) return;
      for (const material of [node.material].flat()) {
        Object.values(material).forEach(collect);
        if (material instanceof ShaderMaterial) {
          Object.values(material.uniforms).forEach(uniform => collect(uniform.value));
        }
      }
    });
  }
  VRMUtils.deepDispose(root);
  for (const bitmap of bitmaps) bitmap.close();
}

/** Measure the posed mesh once so blinking and motion never move the framing. */
export function measureVrm(vrm: VRM) {
  vrm.scene.updateMatrixWorld(true);
  const box = new Box3().setFromObject(vrm.scene, true);
  const size = box.getSize(new Vector3());
  if (!(size.x > 0 && size.y > 0) || !Number.isFinite(size.lengthSq())) {
    throw new Error("VRM has no visible geometry");
  }
  const hips = vrm.humanoid.getNormalizedBoneNode("hips")?.getWorldPosition(new Vector3());
  const knee = vrm.humanoid.getNormalizedBoneNode("leftLowerLeg")?.getWorldPosition(new Vector3());
  const head = vrm.humanoid.getNormalizedBoneNode("head")?.getWorldPosition(new Vector3());
  if (!head) throw new Error("VRM is missing its head bone");
  const waist = hips && hips.y > box.min.y && hips.y < head.y ? hips.y : box.min.y + size.y * 0.5;
  const thigh = knee && knee.y > box.min.y && knee.y < waist ? (waist + knee.y) / 2 : box.min.y + size.y * 0.38;
  return { box, size, head, waist, thigh };
}

export type VrmBounds = ReturnType<typeof measureVrm>;

/** Match logical window coordinates regardless of the display pixel ratio. */
export function frameVrm(
  camera: OrthographicCamera,
  { box, size, waist, thigh }: VrmBounds,
  width: number,
  height: number,
  mode: AvatarDisplayMode,
  scale: number,
  offset: AvatarOffset,
) {
  const bottom = mode === "upper" ? waist : mode === "upper-thigh" ? thigh : box.min.y;
  const pixelsPerUnit = 0.94 * scale * Math.min(width / size.x, height / (box.max.y - bottom));
  const modelWidth = size.x * pixelsPerUnit;
  const modelHeight = size.y * pixelsPerUnit;
  const margin = Math.max(0, (width - Math.min(modelWidth, 80)) / 2);
  const offsetX = Math.min(margin, Math.max(-margin, offset.x));
  const centerX = (box.min.x + box.max.x) / 2 - offsetX / pixelsPerUnit;
  const centerY = mode === "full" ? (box.min.y + box.max.y) / 2 : box.max.y - 0.47 * height / pixelsPerUnit;
  const modelTop = height / 2 - (box.max.y - centerY) * pixelsPerUnit;
  const offsetY = clampAvatarY(offset.y, height, modelTop, modelHeight);
  camera.left = -width / (2 * pixelsPerUnit);
  camera.right = -camera.left;
  camera.top = height / (2 * pixelsPerUnit);
  camera.bottom = -camera.top;
  // Moving the camera up moves the projected avatar down by the same logical pixels.
  camera.position.set(centerX, centerY + offsetY / pixelsPerUnit, box.max.z + size.y);
  camera.near = 0;
  camera.far = size.z + 2 * size.y;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  return { width: modelWidth, height: modelHeight, offset: { x: offsetX, y: offsetY } };
}
