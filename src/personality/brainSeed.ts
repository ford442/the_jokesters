import { embeddingByAxis } from './styleFeatures'

/**
 * Style → "brain" mapping for the shared personality record.
 *
 * The output is shaped for ford442/brain_viz so a record can drive its tensor field directly:
 *  - `profile` is a brain_viz `NeuromodulatorProfile` (src/types.js there) — pass it straight to
 *    `visualizerAPI.setNeuromodulatorParams(profile)`.
 *  - the optional seed volume is `dim³` activity bytes in brain_viz's voxel order
 *    (`index = z·dim² + y·dim + x`, docs/tensor-physics.md §1); a voxel's activity is `byte / 255`.
 *    Lobes follow brain_viz's procedural atlas rules (§3.1.1), so a high frontal weight lights the
 *    same voxels brain_viz calls frontal.
 *
 * The mapping itself is an artistic heuristic, not neuroscience: it only has to be stable,
 * bounded, and the same for every consumer (the_jokesters, weeks_on_fire, Neuro-Weaver).
 */

export const LOBES = ['frontal', 'occipital', 'temporal', 'parietal'] as const
export type Lobe = (typeof LOBES)[number]
export type RegionWeights = Record<Lobe, number>

export const NEUROMODULATORS = ['dopamine', 'serotonin', 'acetylcholine', 'gaba'] as const
export type Neuromodulator = (typeof NEUROMODULATORS)[number]
export type NeuromodulatorMix = Record<Neuromodulator, number>

/** brain_viz `NeuromodulatorProfile` (field names and meanings are theirs). */
export interface NeuromodulatorProfile {
  name: string
  color: string
  diffusionRate: number
  decayRate: number
  pulseSaturation: number
  trailLength: number
  retentionBias: RegionWeights
}

/** Ranges of brain_viz's neuromodulator panel sliders (src/ui-neuromodulator-panel.js). */
export const PROFILE_LIMITS = {
  diffusionRate: [0, 0.5],
  decayRate: [0.8, 1],
  pulseSaturation: [0, 3],
  trailLength: [0, 5],
  retentionBias: [-1, 2],
} as const

/** brain_viz `DEFAULT_PROFILES` (src/neuromodulators.js), copied verbatim — keep in step with it. */
export const BRAIN_VIZ_PROFILES: Readonly<Record<'baseline' | Neuromodulator, Readonly<NeuromodulatorProfile>>> = {
  baseline: { name: 'Baseline (unmodulated)', color: '#ffffff', diffusionRate: 0.1, decayRate: 0.96, pulseSaturation: 1.0, trailLength: 1.0, retentionBias: { frontal: 0.5, occipital: 0.0, temporal: 0.2, parietal: 0.2 } },
  dopamine: { name: 'Dopamine', color: '#ffaa00', diffusionRate: 0.1, decayRate: 0.95, pulseSaturation: 1.2, trailLength: 1.5, retentionBias: { frontal: 1.0, occipital: -0.2, temporal: 0.5, parietal: 0.2 } },
  serotonin: { name: 'Serotonin', color: '#00aaff', diffusionRate: 0.15, decayRate: 0.98, pulseSaturation: 0.8, trailLength: 2.0, retentionBias: { frontal: 0.8, occipital: 0.2, temporal: 0.4, parietal: 0.6 } },
  acetylcholine: { name: 'Acetylcholine', color: '#ff00aa', diffusionRate: 0.05, decayRate: 0.92, pulseSaturation: 1.5, trailLength: 1.0, retentionBias: { frontal: 0.5, occipital: 0.8, temporal: 1.0, parietal: 0.5 } },
  gaba: { name: 'GABA', color: '#00ffaa', diffusionRate: 0.2, decayRate: 0.85, pulseSaturation: 0.5, trailLength: 0.5, retentionBias: { frontal: 0.0, occipital: 0.0, temporal: 0.0, parietal: 0.0 } },
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo))
const r3 = (v: number) => Math.round(v * 1000) / 1000
const mean = (...xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length

/** Lobe weights in [0, 1] from a style embedding. */
export function regionWeightsFromEmbedding(embedding: readonly number[]): RegionWeights {
  const e = embeddingByAxis(embedding)
  return {
    // Executive / planning: asks questions, varied phrasing, rich vocabulary.
    frontal: r3(mean(e.inquisitive, e.lexicalRichness, e.variability)),
    // Visual: emoji and exclamation-heavy, "loud" text.
    occipital: r3(mean(e.emoji, e.exclamatory, e.shouting)),
    // Language / auditory: fillers, contractions, talkative.
    temporal: r3(mean(e.fillers, e.contractions, e.verbosity)),
    // Spatial / numeric: numbers and long precise words.
    parietal: r3(mean(e.numeric, e.wordLength)),
  }
}

/** Neuromodulator mix (sums to 1) from a style embedding. */
export function neuromodulatorMixFromEmbedding(embedding: readonly number[]): NeuromodulatorMix {
  const e = embeddingByAxis(embedding)
  const raw: NeuromodulatorMix = {
    dopamine: 0.15 + mean(e.exclamatory, e.emoji, e.shouting),
    serotonin: 0.15 + mean(e.verbosity, e.trailing, 1 - e.exclamatory),
    acetylcholine: 0.15 + mean(e.inquisitive, e.lexicalRichness, e.wordLength),
    gaba: 0.15 + mean(1 - e.verbosity, 1 - e.exclamatory, 1 - e.emoji) * 0.6,
  }
  const total = NEUROMODULATORS.reduce((a, k) => a + raw[k], 0)
  return Object.fromEntries(NEUROMODULATORS.map((k) => [k, r3(raw[k] / total)])) as NeuromodulatorMix
}

/**
 * The brain_viz profile for a mix + lobe weights: the four built-in profiles blended by the mix,
 * then each lobe's retention nudged by how far its weight sits from 0.5. Always inside
 * {@link PROFILE_LIMITS}.
 */
export function blendProfile(name: string, mix: NeuromodulatorMix, regions: RegionWeights): NeuromodulatorProfile {
  const total = NEUROMODULATORS.reduce((a, k) => a + Math.max(0, mix[k]), 0) || 1
  const wt = (k: Neuromodulator) => Math.max(0, mix[k]) / total
  const blend = (f: (p: NeuromodulatorProfile) => number) => NEUROMODULATORS.reduce((a, k) => a + f(BRAIN_VIZ_PROFILES[k]) * wt(k), 0)
  const dominant = NEUROMODULATORS.reduce((best, k) => (mix[k] > mix[best] ? k : best), NEUROMODULATORS[0])
  const [rlo, rhi] = PROFILE_LIMITS.retentionBias
  return {
    name: name.slice(0, 64),
    color: BRAIN_VIZ_PROFILES[dominant].color,
    diffusionRate: r3(clamp(blend((p) => p.diffusionRate), ...PROFILE_LIMITS.diffusionRate)),
    decayRate: r3(clamp(blend((p) => p.decayRate), ...PROFILE_LIMITS.decayRate)),
    pulseSaturation: r3(clamp(blend((p) => p.pulseSaturation), ...PROFILE_LIMITS.pulseSaturation)),
    trailLength: r3(clamp(blend((p) => p.trailLength), ...PROFILE_LIMITS.trailLength)),
    retentionBias: Object.fromEntries(
      LOBES.map((l) => [l, r3(clamp(blend((p) => p.retentionBias[l]) + (regions[l] - 0.5), rlo, rhi))]),
    ) as RegionWeights,
  }
}

/** FNV-1a 32-bit over a string. Stable across JS engines; the tensor seed. */
export function fnv1a32(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** Seed from the quantised embedding: the same style always gives the same volume. */
export function tensorSeed(embedding: readonly number[]): number {
  return fnv1a32(embedding.map((v) => Math.round(clamp(v, 0, 1) * 255).toString(16).padStart(2, '0')).join(''))
}

/** Per-voxel hash in [0, 1). */
function voxelNoise(seed: number, index: number): number {
  let h = (seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

export const TENSOR_DIM = 32
/** brain_viz BRAIN_RANGE: world half-extent of the field cube. */
const BRAIN_RANGE = 1.6

/** brain_viz §3.1.1 procedural lobe for a world position (null = no lobe). */
function lobeAt(wx: number, wy: number, wz: number): Lobe | null {
  if (wz > 0.5) return 'frontal'
  if (wz < -0.5) return 'occipital'
  if (Math.abs(wx) > 0.8) return 'temporal'
  if (wy > 0.6) return 'parietal'
  return null
}

/**
 * The 32³ seed volume: activity bytes, 0 outside a brain-shaped ellipsoid, inside it the voxel's
 * lobe weight (0.25 for unlabelled tissue) modulated by seeded noise. Deterministic in
 * (seed, regions, dim).
 */
export function buildSeedVolume(seed: number, regions: RegionWeights, dim = TENSOR_DIM): Uint8Array {
  const out = new Uint8Array(dim * dim * dim)
  const world = (i: number) => ((i / dim) * 2 - 1) * BRAIN_RANGE
  let index = 0
  for (let z = 0; z < dim; z++) {
    const wz = world(z)
    for (let y = 0; y < dim; y++) {
      const wy = world(y)
      for (let x = 0; x < dim; x++, index++) {
        const wx = world(x)
        if ((wx / 1.2) ** 2 + (wy / 1.05) ** 2 + (wz / 1.45) ** 2 > 1) continue
        const lobe = lobeAt(wx, wy, wz)
        const base = lobe ? clamp(regions[lobe], 0, 1) : 0.25
        const v = base * (0.6 + 0.4 * voxelNoise(seed, index))
        out[index] = Math.round(clamp(v, 0, 1) * 255)
      }
    }
  }
  return out
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(bin)
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
