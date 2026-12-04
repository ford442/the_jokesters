/**
 * Curated "blessed" model presets for guided onboarding.
 * Keep this list short (≤8) — do not dump the full registry into the launch UI.
 * Order mirrors the OOM ladder (`OOM_MODEL_LADDER` in utils/vramOverrides.ts).
 */

import type { EngineType } from '../llm/EngineFactory'

export type BlessedTier = 'quality' | 'balanced' | 'safe' | 'ultra' | 'cpu' | 'vision'

export interface BlessedPreset {
  /** Model id registered in appConfig / UNIFIED_MODELS */
  id: string
  /** Short label for buttons */
  shortName: string
  /** Dropdown label */
  label: string
  /** Preferred engine for this preset */
  engine: EngineType
  /** Engines that can run it (for filtering) */
  engines: EngineType[]
  /** Approx VRAM needed (MB) */
  vramMB: number
  /** Approx download size for first load (MB) — shown before Load */
  downloadMB: number
  needsF16: boolean
  needsWebGPU: boolean
  tier: BlessedTier
  /** One-line plain-language blurb */
  blurb: string
}

/**
 * Blessed presets — primary recommendation ladder (compiled ctx1024/ctx512 Vicuna libs are unpublished — #216 — so they are not listed) + CPU escape hatch.
 */
export const BLESSED_PRESETS: readonly BlessedPreset[] = [
  {
    id: 'Hermes-3-Llama-3.2-3B-q4f16_1-MLC',
    shortName: 'Hermes-3 3B (fast)',
    label: 'Hermes-3 3B · MLC · ~2 GB · needs f16 ★ Fast',
    engine: 'mlc',
    engines: ['mlc', 'auto'],
    vramMB: 2000,
    downloadMB: 1800,
    needsF16: true,
    needsWebGPU: true,
    tier: 'balanced',
    blurb: 'Best speed on modern GPUs with shader-f16. Great default when VRAM is modest.',
  },
  {
    id: 'Hermes-3-Llama-3.2-3B-q4f32_1-MLC',
    shortName: 'Hermes-3 3B (safe)',
    label: 'Hermes-3 3B q4f32 · MLC · ~2 GB · no f16 needed ★ Safe',
    engine: 'mlc',
    engines: ['mlc', 'auto'],
    vramMB: 2200,
    downloadMB: 1900,
    needsF16: false,
    needsWebGPU: true,
    tier: 'safe',
    blurb: 'Universal WebGPU fallback — works without f16. Reliable on integrated / older GPUs.',
  },
  {
    id: 'vicuna-7b-q4f32-webllm-vps',
    shortName: 'Vicuna 7B',
    label: 'Vicuna 7B q4f32 · MLC · ~4 GB · richer replies',
    engine: 'mlc',
    engines: ['mlc', 'auto'],
    vramMB: 4000,
    downloadMB: 3800,
    needsF16: false,
    needsWebGPU: true,
    tier: 'quality',
    blurb: 'Higher quality multi-agent banter when you have ~4+ GB free VRAM.',
  },
  {
    id: 'Qwen2.5-0.5B-Instruct-ONNX',
    shortName: 'Qwen 0.5B (tiny · GPU or CPU)',
    label: 'Qwen 2.5 0.5B · Transformers.js · ~600 MB download · GPU or CPU/WASM',
    engine: 'transformers',
    engines: ['transformers', 'auto'],
    vramMB: 1500,
    downloadMB: 600,
    needsF16: false,
    needsWebGPU: false,
    tier: 'ultra',
    blurb: 'Smallest option, and the default without WebGPU (CPU/WASM, q4 weights). Download size is not peak RAM. Previous release testing observed ~4–5 GB renderer RAM with voice; actual peak varies and needs remeasurement. CPU speed is device-dependent. Quality is limited.',
  },
  {
    id: 'vicuna-7b-v1.5-GGUF',
    shortName: 'Vicuna GGUF (CPU)',
    label: 'Vicuna 7B · llama.cpp WASM · ~4 GB RAM · no WebGPU',
    engine: 'llamacpp',
    engines: ['llamacpp', 'auto'],
    vramMB: 0,
    downloadMB: 3800,
    needsF16: false,
    needsWebGPU: false,
    tier: 'cpu',
    blurb: 'Runs on CPU via WASM when WebGPU is missing or broken. Slow but works.',
  },
  {
    id: 'Kimi-VL-A3B-Thinking-2506-GGUF',
    shortName: 'Kimi-VL A3B (vision)',
    label: 'Kimi-VL A3B Thinking Q4_K_M · llama.cpp WASM · ~13 GB · high VRAM / multimodal',
    engine: 'llamacpp',
    engines: ['llamacpp', 'auto'],
    vramMB: 13000,
    downloadMB: 10500,
    needsF16: false,
    needsWebGPU: true,
    tier: 'vision',
    blurb: 'Experimental vision-language model. Needs ~12–14 GB peak memory; first load is a ~10.5 GB download (+0.9 GB vision projector). Never auto-recommended.',
  },
] as const

export function getBlessedPreset(id: string): BlessedPreset | undefined {
  return BLESSED_PRESETS.find((p) => p.id === id)
}

export function formatDownloadSize(mb: number): string {
  if (mb >= 1000) return `~${(mb / 1000).toFixed(1)} GB`
  return `~${mb} MB`
}
