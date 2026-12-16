import type { VRM } from "@pixiv/three-vrm";
import { APP_SETTING_KEYS, readJsonSetting } from "@/lib/app-settings";
import type { AudioAnalysis } from "@/lib/audio-player";
import type { IdleBehavior } from "@/lib/generated/ipc";
import type { AvatarPerformer } from "../avatar/useAvatarPerformance";
import type { AppliedCharacterCueProfile } from "../characters/character-cue-profile";
import { LipSyncProcessor } from "../live2d/LipSyncProcessor";

// three-vrm converts VRM 0.x blendshape presets to their 1.0 names on load.
const expressions = {
  happy: ["笑", "微笑", "开心", "高兴", "tap", "joy", "smile", "grin", "encouraging", "bright", "teasing", "ecstatic", "very_happy"],
  sad: ["悲", "悲伤", "难过", "sorrow", "concerned", "very_sad"],
  angry: ["生气", "愤怒", "sulking", "ominous"],
  surprised: ["惊讶", "疑惑", "surprise", "intrigued", "mood_swing"],
  relaxed: ["害羞", "平静", "fun", "shy", "calm", "tender"],
  neutral: ["listening", "focused", "watchful"],
};

function activeCueProfile() {
  return typeof window === "undefined" ? null
    : readJsonSetting<AppliedCharacterCueProfile | null>(APP_SETTING_KEYS.characterCueProfileCache, null);
}

function restingArm(vrm: VRM, side: "left" | "right") {
  const upper = vrm.humanoid.getNormalizedBoneNode(`${side}UpperArm`);
  const lower = vrm.humanoid.getNormalizedBoneNode(`${side}LowerArm`);
  if (!upper || !lower) return null;
  // Normalized bone offsets are in the model's original axes. VRM 0.x and
  // 1.0 face opposite ways, and some exports already have lowered arms.
  const { x, y } = lower.position;
  const sign = Math.sign(x);
  const restAngle = Math.atan2(y, Math.abs(x));
  return { upper, lower, sign, drop: Math.max(0, 1.32 + restAngle) };
}

export class VrmPerformer implements AvatarPerformer {
  private readonly lips = new LipSyncProcessor();
  private readonly arms;
  private readonly head;
  private readonly spine;
  private readonly jaw;
  private readonly forward;
  private readonly expressionsInUse = new Map<string, number>();
  private expression = "";
  private expressionTime = 0;
  private nodTime = 1;
  private elapsed = 0;
  private nextBlink = 2.5;
  private gazeX = 0;
  private gazeY = 0;
  private idle: IdleBehavior | null = null;
  private idleTime = 0;
  private disposed = false;

  constructor(private readonly vrm: VRM) {
    this.arms = [restingArm(vrm, "left"), restingArm(vrm, "right")];
    this.head = vrm.humanoid.getNormalizedBoneNode("head");
    this.spine = vrm.humanoid.getNormalizedBoneNode("spine");
    this.jaw = vrm.humanoid.getNormalizedBoneNode("jaw");
    this.forward = vrm.meta.metaVersion === "0" ? -1 : 1;
  }

  resolveInteractionSemanticCue(gesture: string, hitArea: string) {
    const bindings = activeCueProfile()?.semanticCueMap;
    const area = hitArea.toLowerCase();
    return bindings?.[`interaction:${gesture}_${area}`] ?? bindings?.[`interaction:${gesture}_*`]
      ?? bindings?.[`interaction:*_${area}`] ?? bindings?.["interaction:*_*"]
      ?? (gesture === "rapid_tap" ? "surprised" : "tap");
  }

  playCue(cue: string) {
    if (this.disposed) return;
    const name = cue.trim();
    const key = name.toLowerCase().replace(/^emotion:/, "");
    if (key === "tap" || key === "nod" || key === "点头") this.nodTime = 0;
    const manager = this.vrm.expressionManager;
    if (!manager) return;
    const mapped = activeCueProfile()?.cueMap?.[name]?.expression;
    const preset = Object.entries(expressions).find(([preset, aliases]) =>
      preset === key || aliases.includes(key))?.[0];
    const available = manager.expressions;
    const match = [mapped, name, preset].find(candidate =>
      candidate && available.some(entry => entry.expressionName === candidate));
    if (!match && preset !== "neutral") return;
    this.expression = match ?? "";
    this.expressionTime = 0;
    if (match && !this.expressionsInUse.has(match)) this.expressionsInUse.set(match, 0);
  }

  updateSpeech({ amplitude, lowFreqEnergy, highFreqEnergy }: AudioAnalysis) {
    this.lips.updateAudio(amplitude, lowFreqEnergy, highFreqEnergy);
  }

  playIdleBehavior(behavior: IdleBehavior) {
    this.idle = behavior;
    this.idleTime = 0;
  }

  private updateFace(delta: number) {
    const manager = this.vrm.expressionManager;
    const { mouthOpenY, mouthForm } = this.lips.getValues(delta);
    // Some humanoids only provide a jaw bone, without any mouth morphs.
    if (!manager?.getExpression("aa") && this.jaw) {
      this.jaw.rotation.x = this.forward * mouthOpenY * 0.28;
    }
    if (!manager) return;
    this.expressionTime += delta;
    for (const [name, weight] of this.expressionsInUse) {
      const target = name === this.expression && this.expressionTime < 2.4 ? 0.85 : 0;
      const next = target + (weight - target) * Math.exp(-delta * (target ? 12 : 6));
      manager.setValue(name, next < 0.001 ? 0 : next);
      if (!target && next < 0.001) this.expressionsInUse.delete(name);
      else this.expressionsInUse.set(name, next);
    }

    const blinkTime = this.elapsed - this.nextBlink;
    const blink = Math.max(0, 1 - Math.abs(blinkTime - 0.08) / 0.08);
    if (blinkTime >= 0.16) this.nextBlink = this.elapsed + 2.5 + Math.random() * 3;
    if (manager.getExpression("blink")) manager.setValue("blink", blink);
    else {
      manager.setValue("blinkLeft", blink);
      manager.setValue("blinkRight", blink);
    }

    // Preserve the jaw opening when only the basic vowel is present.
    const rounded = manager.getExpression("oh") ? Math.max(0, mouthForm) : 0;
    const wide = manager.getExpression("ih") ? Math.max(0, -mouthForm) : 0;
    manager.setValue("aa", mouthOpenY * (1 - rounded - wide));
    manager.setValue("oh", mouthOpenY * rounded);
    manager.setValue("ih", mouthOpenY * wide);
  }

  update(delta: number, gaze: { x: number; y: number } | null) {
    if (this.disposed) return;
    this.elapsed += delta;
    this.idleTime += delta;
    this.nodTime += delta;
    const idle = this.idle;
    const duration = idle?.type === "look_around" ? Math.max(0.1, idle.params.duration_ms / 1000) : 2.8;
    const progress = Math.min(1, this.idleTime / duration);
    const motion = Math.sin(Math.PI * progress) ** 2;
    if (progress === 1) this.idle = null;

    const breath = Math.sin(this.elapsed * 1.65);
    const nod = this.nodTime < 0.55 ? Math.sin(Math.PI * this.nodTime / 0.55) ** 2 : 0;
    const pointerX = gaze?.x ?? 0;
    const targetX = idle?.type === "look_around"
      ? pointerX + ((idle.params.direction ?? 0) - pointerX) * motion
      : pointerX;
    const stretch = idle?.type === "stretch" ? motion : 0;
    const sigh = idle?.type === "sigh" ? motion : 0;
    const fidget = idle?.type === "fidget" ? motion * Math.sin(this.idleTime * 7) : 0;
    const hum = idle?.type === "hum" ? motion * Math.sin(this.idleTime * (4 + idle.params.melody_seed % 3)) : 0;
    const response = 1 - Math.exp(-delta * 9);
    this.gazeX += (targetX - this.gazeX) * response;
    this.gazeY += ((gaze?.y ?? 0) - this.gazeY) * response;
    if (this.vrm.lookAt) {
      this.vrm.lookAt.yaw = this.gazeX * 18;
      this.vrm.lookAt.pitch = -this.gazeY * 12;
    }
    this.head?.rotation.set(
      this.forward * (nod * 0.13 + sigh * 0.16 - this.gazeY * 0.14 - stretch * 0.12 - breath * 0.012),
      this.gazeX * 0.28,
      this.forward * (hum * 0.1 + fidget * 0.04),
    );
    this.spine?.rotation.set(this.forward * (0.012 * breath + 0.08 * sigh - 0.06 * stretch), fidget * 0.04, hum * 0.03);
    for (const arm of this.arms) {
      if (!arm) continue;
      arm.upper.rotation.z = arm.sign * (-arm.drop + 0.012 * breath + 0.55 * stretch);
      arm.lower.rotation.y = -arm.sign * this.forward * (0.17 + fidget * 0.1 + 0.25 * stretch);
    }
    this.updateFace(delta);
    this.vrm.update(Math.min(delta, 0.1));
  }

  dispose() {
    this.disposed = true;
    this.expressionsInUse.clear();
    this.vrm.expressionManager?.resetValues();
    this.vrm.lookAt?.reset();
    this.vrm.humanoid.resetNormalizedPose();
  }
}
