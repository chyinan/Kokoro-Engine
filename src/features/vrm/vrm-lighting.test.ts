import { MToonMaterial, VRMExpressionMaterialColorBind, type VRM } from "@pixiv/three-vrm";
import {
  Box3, Color, DirectionalLight, Group, HemisphereLight, Mesh, MeshStandardMaterial,
  Scene, Texture, Vector3, type WebGLRenderer,
} from "three";
import { expect, it } from "vitest";
import { createVrmLighting, reuseKokoroShadeSample, tuneKokoroLace } from "./vrm-lighting";

it("shares only matching diffuse and shade samples from the bundled atlas", () => {
  const matching = new MToonMaterial();
  const shifted = new MToonMaterial();
  const other = new MToonMaterial();
  const atlas = new Texture();
  for (const material of [matching, shifted, other]) {
    material.map = atlas;
    material.shadeMultiplyTexture = atlas.clone();
  }
  shifted.shadeMultiplyTexture!.offset.x = 0.5;
  other.shadeMultiplyTexture = new Texture();
  const shader = matching.fragmentShader;
  reuseKokoroShadeSample({ materials: [matching, shifted, other] });
  expect(matching.fragmentShader).toContain("material.shadeColor *= sampledDiffuseColor.rgb");
  expect(shifted.fragmentShader).toBe(shader);
  expect(other.fragmentShader).toBe(shader);
});

it("restores cloth reflectance before lighting without altering the jacket or emitting light", () => {
  const body = new MToonMaterial();
  body.name = "F00_000_00_Body_00_SKIN";
  const jacket = new MToonMaterial();
  jacket.name = "F00_006_01_Tops_01_CLOTH";
  const original = jacket.fragmentShader;
  const emission = body.emissive.clone();
  tuneKokoroLace({ materials: [body, jacket] });
  expect(body.fragmentShader).toContain("material.diffuseColor += vec3(0.0262 * thread)");
  expect(body.fragmentShader).toContain("material.shadeColor += vec3(0.0146 * thread)");
  expect(body.emissive).toEqual(emission);
  expect(jacket.fragmentShader).toBe(original);
  body.dispose();
  jacket.dispose();
});

function surface(name: string) {
  const material = new MToonMaterial();
  material.name = name;
  material.shadeColorFactor.copy(material.color);
  return material;
}

function setup(meshes: Mesh[], binds: VRMExpressionMaterialColorBind[] = []) {
  const scene = new Group();
  scene.add(...meshes);
  const vrm = { scene, expressionManager: { expressions: [{ binds }] } } as unknown as VRM;
  const box = new Box3(new Vector3(-0.5, 0, -0.2), new Vector3(0.5, 1.7, 0.2));
  const bounds = { box, size: box.getSize(new Vector3()), waist: 0.8, thigh: 0.6, head: new Vector3(0, 1.5, 0) };
  const target = { shadowMap: { enabled: false }, domElement: { dataset: {} } };
  const lightingScene = new Scene();
  const lights = createVrmLighting(lightingScene, vrm, bounds, target as unknown as WebGLRenderer);
  return { ...lights, target, lightingScene };
}

it("leaves flat skin, hair and fabric uncolored in every quality", () => {
  const skin = surface("F00_Face_SKIN");
  const hair = surface("Hair_00_HAIR_01");
  const fabric = surface("F00_008_01_Bottoms_01_CLOTH");
  fabric.shadingShiftFactor = 0.42;
  fabric.shadingToonyFactor = 0.28;
  const flat = [skin, hair, fabric];
  for (const material of flat) {
    material.parametricRimColorFactor.setHex(0);
    material.map = new Texture();
    material.shadeMultiplyTexture = material.map.clone();
  }
  const light = setup(flat.map(m => new Mesh(undefined, m)));
  for (const quality of ["standard", "eco", "high", "standard"] as const) {
    light.configure(quality, null);
    for (const material of flat) {
      expect(material.shadeColorFactor).toEqual(material.color);
      expect(material.parametricRimColorFactor.getHex()).toBe(0);
    }
    expect(fabric.shadingShiftFactor).toBe(0.42);
    expect(fabric.shadingToonyFactor).toBe(0.28);
  }
  light.dispose();
});

it("uses a warm key and keeps the fill neutral when background hues change", () => {
  const light = setup([new Mesh(undefined, surface("cloth"))]);
  const key = light.lightingScene.children.find(node => node instanceof DirectionalLight)!;
  const fill = light.lightingScene.children.find(node => node instanceof HemisphereLight)!;
  light.configure("standard", null);
  expect(key.color.getHex()).toBe(0xfff9ef);
  expect(fill.intensity).toBe(0.57);
  light.configure("standard", { red: 1, green: 0, blue: 0 });
  light.update(5);
  const intensity = fill.intensity;
  expect(intensity).toBeLessThan(0.57);
  light.configure("standard", { red: 0, green: 0.21 / 0.72, blue: 0 });
  light.update(5);
  expect(fill.intensity).toBeCloseTo(intensity);
  expect(fill.color.getHex()).toBe(0xffffff);
  expect(fill.groundColor.getHex()).toBe(0xdedede);
  light.configure("eco", { red: 1, green: 0, blue: 1 });
  expect(key.color.getHex()).toBe(0xfff8f1);
  expect(fill.intensity).toBe(0.84);
  light.dispose();
});

it("preserves authored shading, outlines, expression bindings and non-MToon surfaces", () => {
  const skin = surface("Face");
  skin.shadeColorFactor.set(0x805553);
  const outline = surface("Hair");
  outline.isOutline = true;
  outline.outlineColorFactor.set(0x44101a);
  const shirt = surface("shirt");
  shirt.parametricRimColorFactor.set(0x160043);
  shirt.parametricRimFresnelPowerFactor = 2.3;
  shirt.parametricRimLiftFactor = 0.24;
  shirt.rimLightingMixFactor = 0.3;
  const matcap = new Texture();
  shirt.matcapTexture = matcap;
  shirt.matcapFactor.set(0x71b749);
  const blush = surface("cheek");
  const bind = new VRMExpressionMaterialColorBind({
    material: blush, type: "shadeColor", targetValue: new Color(0xff7777),
  });
  const other = new MeshStandardMaterial({ color: 0x339966 });
  const light = setup([new Mesh(undefined, [skin, outline]), new Mesh(undefined, shirt),
    new Mesh(undefined, blush), new Mesh(undefined, other)], [bind]);
  for (const quality of ["standard", "high", "eco"] as const) {
    light.configure(quality, null);
    expect(skin.shadeColorFactor.getHex()).toBe(0x805553);
    expect(shirt.parametricRimColorFactor.getHex()).toBe(0x160043);
    expect(shirt.parametricRimFresnelPowerFactor).toBe(2.3);
    expect(shirt.parametricRimLiftFactor).toBe(0.24);
    expect(shirt.rimLightingMixFactor).toBe(0.3);
    expect(shirt.matcapTexture).toBe(matcap);
    expect(shirt.matcapFactor.getHex()).toBe(0x71b749);
    expect(outline.shadeColorFactor).toEqual(outline.color);
    expect(outline.outlineColorFactor.getHex()).toBe(0x44101a);
    expect(blush.shadeColorFactor).toEqual(blush.color);
    expect(other.color.getHex()).toBe(0x339966);
  }
  light.dispose();
});

it("limits eye light to highlights and excludes translucent cards from shadow casters", () => {
  const highlight = surface("N00_EyeHighlight_00_EYE (Instance)");
  const lash = surface("FaceEyelash");
  const hair = new Mesh(undefined, surface("Hair"));
  const glass = new Mesh(undefined, surface("Glasses"));
  glass.material.transparent = true;
  const eye = new Mesh(undefined, highlight);
  const light = setup([eye, hair, glass, new Mesh(undefined, lash)]);
  light.configure("high", null);
  expect(highlight.emissive.r).toBeGreaterThan(0);
  expect(highlight.emissive.r).toBe(highlight.emissive.g);
  expect(highlight.emissive.g).toBe(highlight.emissive.b);
  expect(lash.emissive.getHex()).toBe(0);
  expect(eye.receiveShadow || eye.castShadow || glass.castShadow).toBe(false);
  expect(hair.receiveShadow && hair.castShadow && light.target.shadowMap.enabled).toBe(true);
  light.configure("eco", null);
  expect(highlight.emissive.getHex()).toBe(0);
  expect(hair.receiveShadow || hair.castShadow || light.target.shadowMap.enabled).toBe(false);
  light.dispose();
});
