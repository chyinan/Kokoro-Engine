import { Bone, Group, Object3D, Vector3 } from "three";
import {
  VRM, VRMExpression, VRMExpressionManager, VRMHumanoid, VRMLookAt,
  VRMLookAtExpressionApplier, VRMLookAtRangeMap, VRMUtils,
} from "@pixiv/three-vrm";
import { afterEach, expect, it, vi } from "vitest";
import { VrmPerformer } from "./VrmPerformer";
import { stopBrowserSpeech, trackBrowserSpeech } from "@/core/services/browser-speech-timing";

function joint(parent: Object3D, x: number, y: number) {
  const node = new Bone();
  parent.add(node);
  node.position.set(x, y, 0);
  return node;
}

// Use three-vrm's real normalized rig and expression manager, without a GPU.
function setup(version: "0" | "1" = "1", presets?: string[]) {
  const scene = new Group();
  const hips = joint(scene, 0, 0.9);
  const spine = joint(hips, 0, 0.22);
  const head = joint(spine, 0, 0.35);
  const side = (sign: number) => {
    const upperArm = joint(spine, sign * 0.15, 0.2);
    const lowerArm = joint(upperArm, sign * 0.27, 0);
    const upperLeg = joint(hips, sign * 0.09, 0);
    const lowerLeg = joint(upperLeg, 0, -0.44);
    return {
      upperArm, lowerArm, hand: joint(lowerArm, sign * 0.25, 0),
      upperLeg, lowerLeg, foot: joint(lowerLeg, 0, -0.41),
    };
  };
  const left = side(version === "0" ? -1 : 1);
  const right = side(version === "0" ? 1 : -1);
  const humanoid = new VRMHumanoid({
    hips: { node: hips }, spine: { node: spine }, head: { node: head },
    jaw: { node: joint(head, 0, -0.05) },
    leftUpperArm: { node: left.upperArm }, leftLowerArm: { node: left.lowerArm }, leftHand: { node: left.hand },
    rightUpperArm: { node: right.upperArm }, rightLowerArm: { node: right.lowerArm }, rightHand: { node: right.hand },
    leftUpperLeg: { node: left.upperLeg }, leftLowerLeg: { node: left.lowerLeg }, leftFoot: { node: left.foot },
    rightUpperLeg: { node: right.upperLeg }, rightLowerLeg: { node: right.lowerLeg }, rightFoot: { node: right.foot },
  });
  scene.add(humanoid.normalizedHumanBonesRoot);
  const manager = new VRMExpressionManager();
  for (const name of presets ?? ["aa", "ih", "oh", "blink", "happy", "sad", "surprised", "lookUp", "lookLeft"]) {
    manager.registerExpression(new VRMExpression(name));
  }
  const range = new VRMLookAtRangeMap(30, 1);
  const lookAt = new VRMLookAt(humanoid, new VRMLookAtExpressionApplier(manager, range, range, range, range));
  const vrm = new VRM({
    scene, humanoid, lookAt, expressionManager: manager,
    meta: version === "0" ? { metaVersion: "0" } : { metaVersion: "1", name: "Test", authors: [], licenseUrl: "" },
  });
  VRMUtils.rotateVRM0(vrm);
  const performer = new VrmPerformer(vrm);
  performer.update(0, null);
  return { vrm, manager, performer, head, left, right };
}

afterEach(() => vi.unstubAllGlobals());

it("prioritizes timed vowels and closes lips on bilabial stops despite a loud signal", () => {
  const { performer, manager } = setup("1", ["aa", "ih", "ou", "ee", "oh"]);
  const sample = { amplitude: 0.8, lowFreqEnergy: 1, highFreqEnergy: 0 };
  performer.updateSpeech({ ...sample, viseme: "I" });
  performer.update(0.08, null);
  expect(manager.getValue("ih")).toBeGreaterThan(0.6);
  expect(manager.getValue("oh")).toBe(0);
  performer.updateSpeech({ ...sample, viseme: "PP" });
  performer.update(0.04, null);
  expect(manager.getValue("ih")).toBeLessThan(0.01);
  performer.updateSpeech({ ...sample, viseme: "U" });
  performer.update(0.06, null);
  expect(manager.getValue("ou")).toBeGreaterThan(0.5);
});

it.each(["0", "1"] as const)("waves with the palm above the shoulder then lowers the arm on VRM %s", version => {
  const { performer, right, manager } = setup(version);
  performer.playCue(performer.resolveInteractionSemanticCue("long_press", "head"));
  for (let i = 0; i < 45; i++) performer.update(1 / 60, null);
  const wristHeight = () => right.hand.getWorldPosition(new Vector3()).y - right.upperArm.getWorldPosition(new Vector3()).y;
  expect(wristHeight()).toBeGreaterThan(0.09);
  expect(manager.getValue("happy")).toBeGreaterThan(0.6);
  for (let i = 0; i < 48; i++) performer.update(1 / 30, null);
  expect(wristHeight()).toBeLessThan(-0.4);
});

it("lets the eyes lead the head and resolves a mixed-case custom surprise", () => {
  const { performer, vrm, manager } = setup("0", ["Surprised"]);
  performer.playCue("emotion:surprised");
  performer.update(0.06, { x: 1, y: 0 });
  const firstYaw = vrm.lookAt!.yaw;
  const head = vrm.humanoid.getNormalizedBoneNode("head")!;
  expect(head.rotation.y).toBeLessThan(0.1);
  performer.update(0.6, { x: 1, y: 0 });
  expect(head.rotation.y).toBeGreaterThan(0.25);
  expect(vrm.lookAt!.yaw).toBeLessThan(firstYaw);
  expect(manager.getValue("Surprised")).toBeGreaterThan(0.7);
});

it("mixes five mouth shapes without overshooting and closes after a lost audio stream", () => {
  const names = ["aa", "ih", "ou", "ee", "oh"];
  const { performer, manager } = setup("1", names);
  for (const balance of [1, 0, -1]) {
    for (let i = 0; i < 10; i++) {
      performer.updateSpeech({ amplitude: 0.32, lowFreqEnergy: 1 + balance, highFreqEnergy: 1 - balance, midFreqEnergy: 0.45 });
      performer.update(1 / 30, null);
      expect(names.reduce((sum, name) => sum + manager.getValue(name)!, 0)).toBeLessThanOrEqual(1);
    }
    for (const name of balance > 0 ? ["ou", "oh"] : balance < 0 ? ["ih", "ee"] : ["aa"]) {
      expect(manager.getValue(name)).toBeGreaterThan(0.1);
    }
  }
  for (let i = 0; i < 20; i++) performer.update(1 / 30, null);
  for (const name of names) expect(manager.getValue(name)).toBe(0);
});

it("keeps a newer browser utterance active when the previous one ends late", () => {
  vi.stubGlobal("window", { speechSynthesis: { speaking: true, paused: false } });
  const { performer, manager } = setup("1", ["ee"]);
  const first = { rate: 1 } as SpeechSynthesisUtterance;
  const second = { rate: 1 } as SpeechSynthesisUtterance;
  try {
    trackBrowserSpeech(first);
    trackBrowserSpeech(second);
    stopBrowserSpeech(first);
    performer.update(0.05, null);
    expect(manager.getValue("ee")).toBeGreaterThan(0.05);
  } finally {
    stopBrowserSpeech();
  }
  performer.update(0.5, null);
  expect(manager.getValue("ee")).toBe(0);
});

it.each(["0", "1"] as const)("relaxes arms and tracks screen gaze in VRM %s", version => {
  const { manager, performer, head, left, right } = setup(version);
  for (const arm of [left, right]) {
    const shoulder = arm.upperArm.getWorldPosition(new Vector3());
    const wrist = arm.hand.getWorldPosition(new Vector3());
    expect(shoulder.y - wrist.y).toBeGreaterThan(0.42);
    expect(wrist.z).toBeGreaterThan(shoulder.z);
  }
  performer.update(0.3, { x: 1, y: 1 });
  const facing = head.getWorldDirection(new Vector3()).multiplyScalar(version === "0" ? -1 : 1);
  expect(facing.x).toBeGreaterThan(0.2);
  expect(facing.y).toBeGreaterThan(0.08);
  expect(manager.getValue("lookUp")).toBeGreaterThan(0);
  expect(manager.getValue("lookLeft")).toBeGreaterThan(0);
  performer.update(1, null);
  expect(manager.getValue("lookLeft")).toBeCloseTo(0);
});

it("blends the built-in cues, maps character expressions and resets on disposal", () => {
  const { performer, manager } = setup("1", ["happy", "surprised", "dimples"]);
  performer.playCue("微笑");
  performer.update(0.3, null);
  expect(manager.getValue("happy")).toBeGreaterThan(0.7);
  performer.playCue("surprised");
  performer.update(0.6, null);
  expect(manager.getValue("happy")).toBeLessThan(0.04);
  expect(manager.getValue("surprised")).toBeGreaterThan(0.7);
  const profile = { cueMap: { smile: { expression: "dimples" } }, semanticCueMap: { "interaction:tap_head": "smile" } };
  vi.stubGlobal("window", { localStorage: { getItem: () => JSON.stringify(profile) } });
  performer.playCue(performer.resolveInteractionSemanticCue("tap", "Head"));
  performer.update(0.3, null);
  expect(manager.getValue("dimples")).toBeGreaterThan(0.7);
  performer.dispose();
  performer.playCue("happy");
  performer.update(0.3, null);
  expect(manager.getValue("dimples")).toBe(0);
  expect(manager.getValue("happy")).toBe(0);
});

it("varies vowels by frequency balance and relaxes the jaw when playback stops", () => {
  const { manager, performer } = setup();
  performer.updateSpeech({ amplitude: 0.4, lowFreqEnergy: 1, highFreqEnergy: 0 });
  performer.update(0.3, null);
  expect(manager.getValue("oh")).toBeGreaterThan(0.25);
  expect(manager.getValue("ih")).toBe(0);
  performer.updateSpeech({ amplitude: 0.4, lowFreqEnergy: 0, highFreqEnergy: 1 });
  performer.update(0.3, null);
  expect(manager.getValue("ih")).toBeGreaterThan(0.1);
  expect(manager.getValue("oh")).toBe(0);
  performer.updateSpeech({ amplitude: 0, lowFreqEnergy: 0, highFreqEnergy: 0 });
  performer.update(0.7, null);
  for (const name of ["aa", "oh", "ih"]) expect(manager.getValue(name)).toBe(0);
});

it("supports sparse mouth and eyelid presets and settles after idle animation", () => {
  const { performer, vrm, manager } = setup("0", ["aa", "blinkLeft", "blinkRight"]);
  performer.updateSpeech({ amplitude: 0.4, lowFreqEnergy: 1, highFreqEnergy: 0 });
  performer.playIdleBehavior({ type: "look_around", params: { direction: -1, duration_ms: 2000 } });
  performer.update(1, null);
  expect(vrm.lookAt?.yaw).toBeLessThan(-10);
  expect(manager.getValue("aa")).toBeGreaterThan(0.7);
  performer.update(1.58, null);
  expect(vrm.lookAt?.yaw).toBeCloseTo(0);
  expect(manager.getValue("blinkLeft")).toBeCloseTo(1);
  expect(manager.getValue("blinkRight")).toBeCloseTo(1);
  performer.update(0.2, null);
  expect(manager.getValue("blinkLeft")).toBe(0);
});

it("reacts through bones when a model has no facial expressions", () => {
  const { vrm, performer, head } = setup("1", []);
  const jaw = vrm.humanoid.getNormalizedBoneNode("jaw")!;
  performer.playCue(performer.resolveInteractionSemanticCue("tap", "body"));
  performer.updateSpeech({ amplitude: 0.4, lowFreqEnergy: 1, highFreqEnergy: 0 });
  performer.update(0.275, null);
  expect(head.getWorldDirection(new Vector3()).y).toBeLessThan(-0.1);
  expect(jaw.rotation.x).toBeGreaterThan(0.15);
  performer.updateSpeech({ amplitude: 0, lowFreqEnergy: 0, highFreqEnergy: 0 });
  performer.update(0.8, null);
  expect(head.getWorldDirection(new Vector3()).y).toBeCloseTo(0);
  expect(jaw.rotation.x).toBe(0);
});
