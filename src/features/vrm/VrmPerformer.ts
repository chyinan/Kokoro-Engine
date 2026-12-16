import type { VRM } from "@pixiv/three-vrm";
import { APP_SETTING_KEYS, readJsonSetting } from "@/lib/app-settings";
import type { AudioAnalysis } from "@/lib/audio-player";
import type { IdleBehavior } from "@/lib/generated/ipc";
import type { AvatarPerformer } from "../avatar/useAvatarPerformance";
import type { AppliedCharacterCueProfile } from "../characters/character-cue-profile";
import { VrmSpeech } from "./VrmSpeech";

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
  const hand = vrm.humanoid.getNormalizedBoneNode(`${side}Hand`);
  const lower = vrm.humanoid.getNormalizedBoneNode(`${side}LowerArm`);
  if (!upper || !lower) return null;
  // Normalized bone offsets are in the model's original axes. VRM 0.x and
  // 1.0 face opposite ways, and some exports already have lowered arms.
  const { x, y } = lower.position;
  const sign = Math.sign(x);
  const restAngle = Math.atan2(y, Math.abs(x));
  return { upper, lower, hand, sign, drop: Math.max(0, 1.32 + restAngle) };
}

export class VrmPerformer implements AvatarPerformer {
  private readonly lips;
  private readonly chest;
  private readonly neck;
  private readonly eyes;
  private readonly arms;
  private readonly head;
  private readonly spine;
  private eyeX = 0;
  private eyeY = 0;
  private glanceAt = 3.4;
  private glanceX = 0.17;
  private glanceY = -0.063;
  private waveTime = 2;
  private shakeTime = 2;
  private emotion = "";
  private lean = 0;
  private tilt = 0;
  private lift = 0;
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
    this.eyes = vrm.lookAt ? [] : [
      vrm.humanoid.getNormalizedBoneNode("leftEye"),
      vrm.humanoid.getNormalizedBoneNode("rightEye"),
    ];
    this.arms = [restingArm(vrm, "left"), restingArm(vrm, "right")];
    this.head = vrm.humanoid.getNormalizedBoneNode("head");
    this.spine = vrm.humanoid.getNormalizedBoneNode("spine");
    this.neck = vrm.humanoid.getNormalizedBoneNode("neck");
    this.chest = vrm.humanoid.getNormalizedBoneNode("chest");
    this.lips = new VrmSpeech(vrm);
    this.forward = vrm.meta.metaVersion === "0" ? -1 : 1;
  }

  resolveInteractionSemanticCue(gesture: string, hitArea: string) {
    const bindings = activeCueProfile()?.semanticCueMap;
    const area = hitArea.toLowerCase();
    return bindings?.[`interaction:${gesture}_${area}`] ?? bindings?.[`interaction:${gesture}_*`]
      ?? bindings?.[`interaction:*_${area}`] ?? bindings?.["interaction:*_*"]
      ?? (gesture === "rapid_tap" ? "surprised" : gesture === "long_press" ? "wave" : "tap");
  }

  playCue(cue: string) {
    if (this.disposed) return;
    const name = cue.trim();
    const key = name.toLowerCase().replace(/^(emotion|motion):/, "");
    const binding = activeCueProfile()?.cueMap?.[name];
    const motion = binding?.motion_group?.toLowerCase() ?? "";
    const matches = (...names: string[]) => names.includes(key) || names.includes(motion);
    if (matches("tap", "nod", "点头", "yes", "encouraging")) this.nodTime = 0;
    if (matches("no", "shake", "shake_head", "摇头")) this.shakeTime = 0;
    const waving = matches("wave", "greeting", "hello", "挥手", "招手");
    if (waving) this.waveTime = 0;
    const preset = Object.entries(expressions).find(([preset, aliases]) =>
      preset === key || aliases.includes(key))?.[0] ?? (waving ? "happy" : undefined);
    const available = this.vrm.expressionManager?.expressions ?? [];
    const match = [binding?.expression, name, preset].map(candidate => candidate &&
      available.find(entry => entry.expressionName.toLowerCase() === candidate.toLowerCase())?.expressionName
    ).find(Boolean);
    if (!match && !preset) return;
    this.emotion = preset ?? "";
    if (preset === "neutral") this.shakeTime = this.waveTime = this.nodTime = 2;
    this.expression = preset === "neutral" && match?.toLowerCase() === "neutral" ? "" : match ?? "";
    this.expressionTime = 0;
    if (match && !this.expressionsInUse.has(match)) this.expressionsInUse.set(match, 0);
  }

  updateSpeech(data: AudioAnalysis) {
    if (!this.disposed) this.lips.sample(data);
  }

  playIdleBehavior(behavior: IdleBehavior) {
    this.idle = behavior;
    this.idleTime = 0;
  }

  private updateFace(delta: number) {
    const manager = this.vrm.expressionManager;
    this.lips.update(delta);
    this.expressionTime += delta;
    const strength = Math.exp(-Math.max(0, this.expressionTime - 1.85) * 3);
    const blend = (1 - Math.exp(-delta * 7));
    const sad = this.emotion === "sad";
    const startled = this.emotion === "surprised";
    const happy = this.emotion === "happy";
    const lean = sad ? 0.12 : startled ? -0.1 : this.emotion === "angry" ? 0.07 : 0;
    const tilt = happy ? 0.085 : this.emotion === "relaxed" ? -0.07 : sad ? -0.055 : 0;
    this.lean += (lean * strength - this.lean) * blend;
    this.tilt += (tilt * strength - this.tilt) * blend;
    this.lift += ((happy ? 0.05 : startled ? 0.12 : 0) * strength - this.lift) * blend;
    if (!manager) return;
    for (const [name, weight] of this.expressionsInUse) {
      const target = name === this.expression && strength > 0.003 ? 0.85 * strength * (1 - 0.32 * this.lips.opening) : 0;
      const next = target + (weight - target) * Math.exp(-delta * (target ? 12 : 6));
      // Some VRM 1.0 expressions disable every viseme even at tiny weights.
      const suppress = this.lips.opening > 0.025 && manager.getExpression(name)?.overrideMouth === "block";
      manager.setValue(name, suppress || next < 0.001 ? 0 : next);
      if (!target && next < 0.001) this.expressionsInUse.delete(name);
      else this.expressionsInUse.set(name, next);
    }

    const blinkTime = this.elapsed - this.nextBlink;
    const lid = Math.max(0, Math.min(1, blinkTime / 0.065, (0.2 - blinkTime) / 0.12));
    const blink = lid * lid * (3 - 2 * lid);
    if (blinkTime >= 0.2) this.nextBlink = this.elapsed + 2.5 + Math.random() * 3;
    if (manager.getExpression("blink")) manager.setValue("blink", blink);
    else {
      manager.setValue("blinkLeft", blink);
      manager.setValue("blinkRight", blink);
    }
  }

  update(delta: number, gaze: { x: number; y: number } | null) {
    if (this.disposed || !Number.isFinite(delta) || delta < 0) return;
    this.elapsed += delta;
    this.updateFace(delta);
    this.idleTime += delta;
    this.nodTime += delta;
    const idle = this.idle;
    const duration = idle?.type === "look_around" ? Math.max(0.1, idle.params.duration_ms / 1000) : 2.8;
    const progress = Math.min(1, this.idleTime / duration);
    const motion = Math.sin(Math.PI * progress) ** 2;
    if (progress === 1) this.idle = null;

    const breath = Math.sin(this.elapsed * 1.65 + 0.18 * Math.sin(this.elapsed * 0.73));
    const sway = Math.sin(this.elapsed * 0.78) * Math.sin(this.elapsed * 0.34);
    this.waveTime += delta;
    this.shakeTime += delta;
    // Fold the elbow before lifting the upper arm, then linger for two wrist beats.
    const raise = Math.min(1, this.waveTime / 0.44, Math.max(0, (1.8 - this.waveTime) / 0.5));
    const wave = raise * raise * (3 - 2 * raise);
    const shake = this.shakeTime < 0.86 ? Math.sin(Math.PI * this.shakeTime / 0.86) ** 2 * Math.sin(this.shakeTime * 15) : 0;
    const nod = this.nodTime < 0.55 ? Math.sin(Math.PI * this.nodTime / 0.55) ** 2 : 0;
    const pointerX = gaze?.x ?? 0;
    const targetX = idle?.type === "look_around"
      ? pointerX + ((idle.params.direction ?? 0) - pointerX) * motion
      : pointerX;
    const stretch = idle?.type === "stretch" ? motion : 0;
    const sigh = idle?.type === "sigh" ? motion : 0;
    const fidget = idle?.type === "fidget" ? motion * Math.sin(this.idleTime * 7) : 0;
    const hum = idle?.type === "hum" ? motion * Math.sin(this.idleTime * (4 + idle.params.melody_seed % 3)) : 0;
    if (this.elapsed >= this.glanceAt + 0.65) {
      this.glanceAt = this.elapsed + 2.3 + Math.random() * 3;
      this.glanceX = (Math.random() - 0.5) * 0.52;
      this.glanceY = (Math.random() - 0.58) * 0.3;
    }
    const glance = !gaze && !idle && this.elapsed >= this.glanceAt ? 1 - this.lips.opening : 0;
    const x = Math.max(-1, Math.min(1, targetX + this.glanceX * glance));
    const y = Math.max(-1, Math.min(1, (gaze?.y ?? 0) + this.glanceY * glance));
    // Eyes acquire the target first. The head catches up and takes over
    // some of the angle, so eyes don't remain pinned at their limits.
    const acquire = 1 - Math.exp(-delta * 29);
    const follow = 1 - Math.exp(-delta * 6.5);
    this.eyeX += (x - this.eyeX) * acquire;
    this.eyeY += (y - this.eyeY) * acquire;
    this.gazeX += (x - this.gazeX) * follow;
    this.gazeY += (y - this.gazeY) * follow;
    if (this.vrm.lookAt) {
      this.vrm.lookAt.yaw = this.eyeX * 22 - this.gazeX * 9;
      this.vrm.lookAt.pitch = -this.eyeY * 15 + this.gazeY * 6;
    } else {
      for (const eye of this.eyes) {
        eye?.rotation.set(-this.forward * this.eyeY * 0.13, this.eyeX * 0.19, 0);
      }
    }
    const pitch = nod * 0.13 + sigh * 0.16 - this.gazeY * 0.14 - stretch * 0.12
      - breath * 0.012 + this.lean + this.lips.accent * 0.034;
    const yaw = this.gazeX * 0.28 + shake * 0.27;
    const roll = hum * 0.1 + fidget * 0.04 + this.tilt + sway * 0.018;
    const neckShare = this.neck ? 0.32 : 0;
    this.neck?.rotation.set(this.forward * pitch * neckShare, yaw * neckShare, this.forward * roll * neckShare);
    this.head?.rotation.set(this.forward * pitch * (1 - neckShare), yaw * (1 - neckShare), this.forward * roll * (1 - neckShare));
    this.spine?.rotation.set(this.forward * (0.012 * breath + 0.08 * sigh - 0.06 * stretch + 0.32 * this.lean),
      fidget * 0.04 + this.gazeX * 0.04, this.forward * (hum * 0.03 + sway * 0.017));
    this.chest?.rotation.set(this.forward * (-0.019 * breath + 0.023 * sigh), this.gazeX * 0.035, this.forward * this.tilt * 0.22);
    for (const [index, arm] of this.arms.entries()) {
      if (!arm) continue;
      const greet = index === 1 ? wave : 0;
      const beat = this.lips.accent * (index === 0 ? 0.13 : 0.06);
      arm.upper.rotation.z = arm.sign * (-arm.drop + 0.012 * breath + 0.55 * stretch + this.lift + beat + greet * (arm.drop - 0.20));
      arm.lower.rotation.y = -arm.sign * this.forward * (0.17 + fidget * 0.1 + 0.25 * stretch + beat * 2);
      arm.lower.rotation.z = arm.sign * Math.sqrt(greet) * (2.44 + 0.13 * Math.sin(this.waveTime * 14));
      if (arm.hand) {
        arm.hand.rotation.x = -arm.sign * this.forward * greet * 1.32;
        arm.hand.rotation.z = arm.sign * (greet * (-0.49 + 0.21 * Math.sin(this.waveTime * 14 - 0.6)) + fidget * 0.09);
      }
    }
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
