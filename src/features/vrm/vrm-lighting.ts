import { MToonMaterial, VRMExpressionMaterialColorBind, type VRM } from "@pixiv/three-vrm";
import {
  Color, DirectionalLight, HemisphereLight, Mesh, PCFShadowMap, SRGBColorSpace, Vector3,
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
      vec3 thread = vec3(0.024, 0.026, 0.034) * fabric * (1.0 + 0.62 * lace);
      material.diffuseColor += thread;
      material.shadeColor += thread * vec3(0.58, 0.54, 0.64);
      ${marker}`);
  }
}

function materialTuning(material: MToonMaterial) {
  const name = material.name;
  if (glint.test(name) && material.emissive.getHex() === 0) {
    return (quality: VrmQuality) => {
      material.emissive.setScalar(quality === "high" ? 0.2 : quality === "standard" ? 0.09 : 0);
    };
  }
  if (faceDetail.test(name)) return;

  // Many VRoid exports use the exact same color and image for both sides.
  // Keep hand-painted shade ramps, existing rim lights and colored shading intact.
  const flat = material.shadeColorFactor.equals(material.color)
    && material.shadeMultiplyTexture?.source === material.map?.source
    && !material.shadingShiftTexture;
  if (!flat) return;

  const skin = /skin|肌|顔|face/i.test(name);
  const hair = /hair|髪|发|髮/i.test(name);
  const shade = material.shadeColorFactor.clone();
  const shift = material.shadingShiftFactor;
  const toony = material.shadingToonyFactor;
  const rim = material.parametricRimColorFactor.clone();
  const power = material.parametricRimFresnelPowerFactor;
  const lift = material.parametricRimLiftFactor;
  const mix = material.rimLightingMixFactor;
  const tint = new Color(skin ? 0xffced1 : hair ? 0x7a5b82 : 0xbc9ab3);
  return (quality: VrmQuality) => {
    const enhanced = quality !== "eco";
    material.shadeColorFactor.copy(shade);
    if (enhanced) material.shadeColorFactor.multiply(tint);
    material.shadingShiftFactor = enhanced ? (skin ? 0.11 : -0.16) : shift;
    material.shadingToonyFactor = enhanced ? (skin ? 0.48 : hair ? 0.74 : 0.82) : toony;
    if (rim.getHex() === 0 && !material.rimMultiplyTexture) {
      material.parametricRimColorFactor.copy(rim);
      if (enhanced) material.parametricRimColorFactor.set(skin ? 0x522519 : hair ? 0x764338 : 0x705461);
      material.parametricRimFresnelPowerFactor = enhanced ? 3 : power;
      material.parametricRimLiftFactor = enhanced ? 0 : lift;
      material.rimLightingMixFactor = enhanced ? 0.18 : mix;
    }
  };
}

export function createVrmLighting(scene: Scene, vrm: VRM, bounds: VrmBounds, renderer: WebGLRenderer) {
  const key = new DirectionalLight();
  const fill = new HemisphereLight(0xffffff, 0xd8ddff);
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
  const tuners = Array.from(materials, materialTuning);
  const targetSky = new Color();
  const targetGround = new Color();
  let targetIntensity = 0;
  let activeQuality: VrmQuality | undefined;

  function configure(quality: VrmQuality, sample: BackgroundLight | null) {
    const switched = activeQuality !== quality;
    if (switched) {
      setQuality(quality);
      activeQuality = quality;
      renderer.domElement.dataset.vrmQuality = quality;
    }
    targetSky.set(0xffffff);
    targetGround.set(0xd8ddff);
    targetIntensity = quality === "eco" ? 0.84 : 0.57;
    if (quality !== "eco" && sample) {
      const { red, green, blue } = sample;
      const color = new Color().setRGB(red, green, blue, SRGBColorSpace);
      targetSky.lerp(color, 0.28);
      targetGround.lerp(color, 0.5);
      targetIntensity = 0.45 + 0.38 * (0.21 * red + 0.72 * green + 0.07 * blue);
    }
    if (switched) {
      fill.color.copy(targetSky);
      fill.groundColor.copy(targetGround);
      fill.intensity = targetIntensity;
    }
  }

  function setQuality(quality: VrmQuality) {
    const eco = quality === "eco";
    const shadows = quality === "high" && casters.length > 0;
    key.color.set(eco ? 0xfff8f1 : 0xfff9ef);
    key.intensity = Math.PI * (eco ? 0.68 : 0.73);
    key.position.set(eco ? 1 : -3.6, eco ? 2 : 3.5, 3).setLength(radius * 2).add(center);
    for (const tune of tuners) tune?.(quality);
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
    fill.color.lerp(targetSky, weight);
    fill.groundColor.lerp(targetGround, weight);
    fill.intensity += (targetIntensity - fill.intensity) * weight;
  }

  return { configure, update, dispose: () => key.dispose() };
}
