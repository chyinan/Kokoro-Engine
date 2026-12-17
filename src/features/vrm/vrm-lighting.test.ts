import { MToonMaterial, VRMExpressionMaterialColorBind, type VRM } from "@pixiv/three-vrm";
import { Box3, Color, Group, Mesh, MeshStandardMaterial, Scene, Texture, Vector3, type WebGLRenderer } from "three";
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
  expect(body.fragmentShader).toContain("material.diffuseColor += thread");
  expect(body.fragmentShader).toContain("material.shadeColor += thread");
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
  const lights = createVrmLighting(new Scene(), vrm, bounds, target as unknown as WebGLRenderer);
  return { ...lights, target };
}

it("gives flat skin, hair and fabric distinct ramps and restores them after repeated switches", () => {
  const skin = surface("F00_Face_SKIN");
  const hair = surface("Hair_00_HAIR_01");
  const fabric = surface("Tops_CLOTH");
  const base = hair.shadingShiftFactor;
  const light = setup([skin, hair, fabric, hair].map(m => new Mesh(undefined, m)));
  light.configure("standard", null);
  expect(skin.shadeColorFactor.g).toBeGreaterThan(fabric.shadeColorFactor.g);
  expect(skin.shadingShiftFactor).toBeGreaterThan(hair.shadingShiftFactor);
  const shadedHair = hair.shadeColorFactor.clone();
  expect(hair.parametricRimColorFactor.r).toBeGreaterThan(0);
  light.configure("high", null);
  expect(hair.shadeColorFactor).toEqual(shadedHair);
  light.configure("eco", null);
  expect(hair.shadingShiftFactor).toBe(base);
  expect(hair.shadeColorFactor).toEqual(hair.color);
  expect(hair.parametricRimColorFactor.getHex()).toBe(0);
  light.configure("standard", null);
  expect(hair.shadeColorFactor).toEqual(shadedHair);
  light.dispose();
});

it("preserves authored shading, outlines, expression bindings and non-MToon surfaces", () => {
  const skin = surface("Face");
  skin.shadeColorFactor.set(0x805553);
  const outline = surface("Hair");
  outline.isOutline = true;
  const shirt = surface("shirt");
  shirt.parametricRimColorFactor.set(0x160043);
  const blush = surface("cheek");
  const bind = new VRMExpressionMaterialColorBind({
    material: blush, type: "shadeColor", targetValue: new Color(0xff7777),
  });
  const other = new MeshStandardMaterial({ color: 0x339966 });
  const light = setup([new Mesh(undefined, [skin, outline]), new Mesh(undefined, shirt),
    new Mesh(undefined, blush), new Mesh(undefined, other)], [bind]);
  light.configure("high", null);
  expect(skin.shadeColorFactor.getHex()).toBe(0x805553);
  expect(shirt.parametricRimColorFactor.getHex()).toBe(0x160043);
  expect(outline.shadeColorFactor).toEqual(outline.color);
  expect(blush.shadeColorFactor).toEqual(blush.color);
  expect(other.color.getHex()).toBe(0x339966);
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
  expect(lash.emissive.getHex()).toBe(0);
  expect(eye.receiveShadow || eye.castShadow || glass.castShadow).toBe(false);
  expect(hair.receiveShadow && hair.castShadow && light.target.shadowMap.enabled).toBe(true);
  light.configure("eco", null);
  expect(highlight.emissive.getHex()).toBe(0);
  expect(hair.receiveShadow || hair.castShadow || light.target.shadowMap.enabled).toBe(false);
  light.dispose();
});
