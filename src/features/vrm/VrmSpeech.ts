import type { VRM } from "@pixiv/three-vrm";
import type { AudioAnalysis } from "@/lib/audio-player";
import type { Viseme } from "@/lib/speech-visemes";
import { browserSpeechPhase } from "@/core/services/browser-speech-timing";

const vowels = ["aa", "ih", "ou", "ee", "oh"] as const;
const related = [0, 3, 4, 1, 2];
// VRM 1.0 aa / ih / ou / ee / oh, followed by relative aperture.
const shapes: Record<Viseme, readonly number[]> = {
  aa: [1,0,0,0,0,1], I: [0,1,0,0,0,0.65], U: [0,0,1,0,0,0.68],
  E: [0,0,0,1,0,0.82], O: [0,0,0,0,1,0.95],
  PP: [0,0,0,0,0,0], sil: [0,0,0,0,0,0],
  FF: [0,0.7,0,0.3,0,0.21], SS: [0,0.84,0,0.16,0,0.25],
  TH: [0.22,0.38,0,0.4,0,0.32], DD: [0.35,0.25,0,0.4,0,0.35],
  kk: [0.7,0,0,0.3,0,0.48], nn: [0,0.42,0,0.58,0,0.28],
  RR: [0.35,0,0.4,0,0.25,0.43], CH: [0,0,0.74,0,0.26,0.42],
};
const unit = (v: number) => Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;

/** Blend a bounded mouth opening across the model's available vowel shapes. */
export class VrmSpeech {
  private age = Infinity;
  private viseme?: Viseme;
  private volume = 0;
  private balance = 0;
  private center = 0;
  private readonly targets = new Float32Array(5);
  private readonly weights = new Float32Array(5);
  private readonly available;
  private readonly fallback;
  private readonly jaw;
  opening = 0;
  accent = 0;

  constructor(private readonly vrm: VRM) {
    this.available = vowels.map(name => vrm.expressionManager?.getExpression(name));
    this.fallback = this.available.findIndex(Boolean);
    this.jaw = vrm.humanoid.getNormalizedBoneNode("jaw");
  }

  sample(data: AudioAnalysis) {
    this.age = 0;
    this.viseme = data.viseme;
    this.volume = unit((data.amplitude - 0.014) * 2.35);
    const low = unit(data.lowFreqEnergy);
    const high = unit(data.highFreqEnergy);
    const mid = unit(data.midFreqEnergy ?? 0);
    this.balance = Math.tanh(2.2 * (low - high) / (low + high + 0.04));
    this.center = unit(1.6 * mid / (mid + low + high + 0.04));
  }

  update(dt: number) {
    const phase = browserSpeechPhase();
    let level = this.age > 0.18 ? 0 : this.volume;
    let balance = this.balance;
    let center = this.center;
    if (phase !== null && !level) {
      level = 0.54 * (0.5 + 0.5 * Math.sin(phase * 29 + Math.sin(phase * 9)));
      balance = Math.sin(phase * 11) * 0.65;
      center = 0.34;
    }
    this.age += dt;
    const shape = phase === null && this.age <= 0.18 && this.viseme ? shapes[this.viseme] : undefined;
    if (shape) level = shape[5] * (0.44 + 0.56 * level);
    const opening = this.opening + (level - this.opening) *
      (1 - Math.exp(-dt * (shape ? (level === 0 ? 120 : 58) : level > this.opening ? 38 : 24)));
    this.accent = Math.max(this.accent * Math.exp(-dt * 7), opening - this.opening);
    this.opening = opening < 0.001 ? 0 : opening;
    if (this.fallback < 0) {
      if (this.jaw) this.jaw.rotation.x = (this.vrm.meta.metaVersion === "0" ? -1 : 1) * this.opening * 0.28;
      return;
    }
    // Spectral tilt controls lip rounding. Stronger, mid-rich sounds open
    // the aperture, while quiet vowels tend toward pursed or narrow shapes.
    const round = Math.max(0, balance) * (1 - center * 0.65);
    const spread = Math.max(0, -balance) * (1 - center * 0.4);
    const wide = 0.2 + 0.55 * this.opening;
    const targets = this.targets;
    targets[0] = 1 - round - spread;
    targets[1] = spread * (1 - wide);
    targets[2] = round * (1 - wide);
    targets[3] = spread * wide;
    targets[4] = round * wide;
    if (shape) {
      for (let i = 0; i < vowels.length; i++) targets[i] = shape[i];
    }
    for (let i = 0; i < vowels.length; i++) {
      if (this.available[i]) continue;
      const alternate = related[i];
      targets[this.available[alternate] ? alternate : this.fallback] += targets[i];
    }
    const blend = 1 - Math.exp(-dt * (shape ? 65 : 32));
    for (let i = 0; i < vowels.length; i++) {
      const expression = this.available[i];
      if (!expression) continue;
      this.weights[i] += (targets[i] - this.weights[i]) * blend;
      const weight = this.weights[i] * this.opening;
      expression.weight = weight < 0.001 ? 0 : weight;
    }
  }
}
