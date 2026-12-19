import { MToonMaterial, VRMExpressionMaterialColorBind, type VRM } from "@pixiv/three-vrm";
import {
  DirectionalLight, HemisphereLight, Mesh, PCFShadowMap, Vector3,
  type Material, type Scene, type WebGLRenderer,
} from "three";
import type { BackgroundLight } from "../avatar/AvatarStage";
import type { VrmQuality } from "./vrm-quality";
import type { VrmBounds } from "./vrm-scene";

const faceDetail = /eye|lash|brow|mouth|teeth|tongue|睫|まつげ|眉|瞳|口/i;
const glint = /eye[ _.-]*(?:high ?light|shine|catch)|ハイライト|眼睛高光/i;

// The bundled avatar uses the same UVs and sampler for its lit and shaded colors.
// Only reuse that sample when the installed MToon shader exposes it.
export function reuseKokoroShadeSample(vrm: Pick<VRM, "materials">) {
  for (const material of vrm.materials ?? []) {
    if (!(material instanceof MToonMaterial)) continue;
    const { map, shadeMultiplyTexture: shade } = material;
    if (!map || !shade || map.source !== shade.source || map.colorSpace !== shade.colorSpace ||
        map.wrapS !== shade.wrapS || map.wrapT !== shade.wrapT || map.minFilter !== shade.minFilter ||
        map.magFilter !== shade.magFilter || map.flipY !== shade.flipY || map.channel !== shade.channel ||
        map.anisotropy !== shade.anisotropy) continue;
    if (map.matrixAutoUpdate) map.updateMatrix();
    if (shade.matrixAutoUpdate) shade.updateMatrix();
    if (!map.matrix.equals(shade.matrix)) continue;
    if (!material.fragmentShader.includes("vec4 sampledDiffuseColor = texture2D( map, mapUv );")) continue;
    material.fragmentShader = material.fragmentShader.replace(
      "texture2D( shadeMultiplyTexture, shadeMultiplyTextureUv ).rgb", "sampledDiffuseColor.rgb",
    );
  }
}

/** The built-in body atlas paints lace threads at zero reflectance. Restore
 * diffuse reflectance before the MToon lighting pass, including its shade ramp.
 * This UV island is specific to AvatarSample_A · Kokoro. */
export function tuneKokoroLace(vrm: Pick<VRM, "materials">) {
  for (const material of vrm.materials ?? []) {
    if (!(material instanceof MToonMaterial) || material.isOutline ||
        !material.name.startsWith("F00_000_00_Body_00_SKIN")) continue;
    const marker = "material.shadingShift = shadingShiftFactor;";
    material.fragmentShader = material.fragmentShader.replace(marker, `
      float fabric = (1.0 - smoothstep(0.08, 0.18, max(max(diffuseColor.r, diffuseColor.g), diffuseColor.b)))
        * smoothstep(0.12, 0.15, uv.y) * (1.0 - smoothstep(0.39, 0.45, uv.y))
        * (1.0 - smoothstep(0.18, 0.24, abs(uv.x - 0.5)));
      float lace = 1.0 - smoothstep(0.002, 0.022, diffuseColor.g);
      float thread = fabric * (1.0 + 0.62 * lace);
      material.diffuseColor += vec3(0.0262 * thread);
      material.shadeColor += vec3(0.0146 * thread);
      ${marker}`);
  }
}

function eyeGlintTuning(material: MToonMaterial) {
  // Add only a neutral eye glint; the model owns all rim and shade settings.
  if (glint.test(material.name) && material.emissive.getHex() === 0) {
    return (quality: VrmQuality) => {
      material.emissive.setScalar(quality === "high" ? 0.2 : quality === "standard" ? 0.09 : 0);
    };
  }
}

export function createVrmLighting(scene: Scene, vrm: VRM, bounds: VrmBounds, renderer: WebGLRenderer) {
  const key = new DirectionalLight();
  // Keep the fill neutral. Only the key light adds warmth.
  const fill = new HemisphereLight(0xffffff, 0xdedede);
  scene.add(key, key.target, fill);
  const center = bounds.box.getCenter(new Vector3());
  const radius = bounds.size.length() * 0.56;
  key.target.position.copy(center);
  const shadow = key.shadow;
  shadow.mapSize.set(1024, 1024);
  shadow.normalBias = radius * 0.003;
  shadow.bias = -0.0003;
  shadow.radius = 2;
  shadow.intensity = 0.58;
  Object.assign(shadow.camera, {
    left: -radius, right: radius, top: radius, bottom: -radius,
    near: radius * 0.5, far: radius * 4,
  });
  shadow.camera.updateProjectionMatrix();

  // VRM expressions reset their bound material colors on each animation frame.
  const bound = new Set<Material>();
  for (const expression of vrm.expressionManager?.expressions ?? []) {
    for (const bind of expression.binds) {
      if (bind instanceof VRMExpressionMaterialColorBind) bound.add(bind.material);
    }
  }
  const materials = new Set<MToonMaterial>();
  const casters: Mesh[] = [];
  const receivers: Mesh[] = [];
  vrm.scene.traverse(object => {
    if (!(object instanceof Mesh)) return;
    const surfaces = [object.material].flat().filter(m => !(m instanceof MToonMaterial && m.isOutline));
    if (!surfaces.length) return;
    for (const m of surfaces) {
      if (m instanceof MToonMaterial && !bound.has(m)) materials.add(m);
    }
    // Transparent eyelashes and face overlay cards would cast solid rectangles.
    if (surfaces.some(m => faceDetail.test(m.name))) return;
    receivers.push(object);
    if (surfaces.every(m => !m.transparent || m.alphaTest > 0)) casters.push(object);
  });
  const glints = Array.from(materials, eyeGlintTuning);
  let targetIntensity = 0;
  let activeQuality: VrmQuality | undefined;

  function configure(quality: VrmQuality, sample: BackgroundLight | null) {
    const switched = activeQuality !== quality;
    if (switched) {
      setQuality(quality);
      activeQuality = quality;
      renderer.domElement.dataset.vrmQuality = quality;
    }
    targetIntensity = quality === "eco" ? 0.84 : 0.57;
    if (quality !== "eco" && sample) {
      // Adapt to the background's brightness without casting its hue on fabric or skin.
      const { red, green, blue } = sample;
      targetIntensity = 0.45 + 0.38 * (0.21 * red + 0.72 * green + 0.07 * blue);
    }
    if (switched) fill.intensity = targetIntensity;
  }

  function setQuality(quality: VrmQuality) {
    const eco = quality === "eco";
    const shadows = quality === "high" && casters.length > 0;
    key.color.set(eco ? 0xfff8f1 : 0xfff9ef);
    key.intensity = Math.PI * (eco ? 0.68 : 0.73);
    key.position.set(eco ? 1 : -3.6, eco ? 2 : 3.5, 3).setLength(radius * 2).add(center);
    for (const tune of glints) tune?.(quality);
    for (const mesh of casters) mesh.castShadow = shadows;
    for (const mesh of receivers) mesh.receiveShadow = shadows;
    key.castShadow = shadows;
    renderer.shadowMap.type = PCFShadowMap;
    renderer.shadowMap.enabled = shadows;
    if (!shadows && shadow.map) {
      shadow.dispose();
      shadow.map = null;
    }
  }

  function update(delta: number) {
    const weight = 1 - Math.exp(-delta * 4);
    fill.intensity += (targetIntensity - fill.intensity) * weight;
  }

  return { configure, update, dispose: () => key.dispose() };
}
