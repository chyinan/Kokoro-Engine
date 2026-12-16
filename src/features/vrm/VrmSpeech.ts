import type { VRM } from "@pixiv/three-vrm";
import type { AudioAnalysis } from "@/lib/audio-player";
import { browserSpeechPhase } from "@/core/services/browser-speech-timing";

const vowels = ["aa", "ih", "ou", "ee", "oh"] as const;
const related = [0, 3, 4, 1, 2];
const unit = (v: number) => Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;

/** Blend a bounded mouth opening across the model's available vowel shapes. */
export class VrmSpeech {
  private age = Infinity;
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
    const opening = this.opening + (level - this.opening) *
      (1 - Math.exp(-dt * (level > this.opening ? 38 : 24)));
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
    for (let i = 0; i < vowels.length; i++) {
      if (this.available[i]) continue;
      const alternate = related[i];
      targets[this.available[alternate] ? alternate : this.fallback] += targets[i];
    }
    const blend = 1 - Math.exp(-dt * 32);
    for (let i = 0; i < vowels.length; i++) {
      const expression = this.available[i];
      if (!expression) continue;
      this.weights[i] += (targets[i] - this.weights[i]) * blend;
      const weight = this.weights[i] * this.opening;
      expression.weight = weight < 0.001 ? 0 : weight;
    }
  }
}
