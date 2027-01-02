/**
 * Canonical agent → Supertonic voice style mapping.
 *
 * Single source of truth for both TTS engines (`AudioEngine.ts` legacy /
 * `OptimizedAudioEngine.ts` optimized, selected via bootstrap's `?legacyAudio`
 * flag) so the two never drift into different voice assignments again.
 *
 * Only 4 style files are hosted at `${VPS_STORAGE_URL}/tts/voice_styles/`
 * (M1, M2, F1, F2) for 5 agents, so one pair must share a style id. Robot
 * shares Philosopher's M2 (deep, monotone-capable) rather than Scientist's
 * M1 — a robotic delivery reads better on a voice that already has slow,
 * flat range. The two are told apart by `CHARACTER_SPEEDS` in `chatLog.ts`:
 * Philosopher is deliberately slow (0.6), Robot is faster and metronomic
 * (0.85) rather than dragging like the Philosopher.
 */

export type SupertonicStyleId = 'F1' | 'F2' | 'M1' | 'M2'

export type AgentVoiceId = 'comedian' | 'philosopher' | 'scientist' | 'techBro' | 'robot'

export const SUPERTONIC_STYLE_IDS: readonly SupertonicStyleId[] = ['M1', 'M2', 'F1', 'F2']

export const DEFAULT_VOICE_STYLE: SupertonicStyleId = 'F1'

/** Covers all 5 `src/cast/defaultCast.ts` ids — every entry uses a real hosted style file. */
export const AGENT_VOICE_MAP: Record<AgentVoiceId, SupertonicStyleId> = {
  comedian: 'F1',
  philosopher: 'M2',
  scientist: 'M1',
  techBro: 'F2',
  robot: 'M2',
}

/** Resolves an agent id to a hosted Supertonic style, falling back to the default voice. */
export function resolveVoiceStyle(agentId: string): SupertonicStyleId {
  const mapped = AGENT_VOICE_MAP[agentId as AgentVoiceId]
  return mapped ?? DEFAULT_VOICE_STYLE
}

/** Runtime per-agent voice overrides (custom cast). Empty by default, so shipped behavior is unchanged. */
const voiceOverrides = new Map<string, SupertonicStyleId>()

export function setVoiceOverrides(overrides: Readonly<Record<string, SupertonicStyleId>>): void {
  voiceOverrides.clear()
  for (const [agentId, style] of Object.entries(overrides)) {
    if (SUPERTONIC_STYLE_IDS.includes(style)) voiceOverrides.set(agentId, style)
  }
}

/** Set (or clear with null) one agent's voice — used by the cast editor's live voice preview. */
export function setVoiceOverride(agentId: string, style: SupertonicStyleId | null): void {
  if (style && SUPERTONIC_STYLE_IDS.includes(style)) voiceOverrides.set(agentId, style)
  else voiceOverrides.delete(agentId)
}

/**
 * Style id for an agent as the TTS engines should see it: cast override → canonical map →
 * the id itself (the engines validate it against SUPERTONIC_STYLE_IDS and fall back to the default).
 */
export function voiceFor(agentId: string): string {
  return voiceOverrides.get(agentId) ?? AGENT_VOICE_MAP[agentId as AgentVoiceId] ?? agentId
}

/** What happens to an agent's lines on top of the hosted style (today: only the viewer's double). */
export interface VoiceFx {
  /** Changes whenever the result would sound different; part of the TTS cache key. */
  id: string
  /** Multiplies the requested speaking speed. */
  speed: number
  /** Formant-safe pitch ratio; not used for lines that `convert` handles. */
  pitch: number
  /** Re-voices a finished line, or resolves to null when it cannot. Never rejects. */
  convert?: (audio: Float32Array, sampleRate: number) => Promise<{ audioData: Float32Array; sampleRate: number } | null>
}

const voiceFx = new Map<string, VoiceFx>()

export function setVoiceFx(agentId: string, fx: VoiceFx | null): void {
  if (fx) voiceFx.set(agentId, fx)
  else voiceFx.delete(agentId)
}

export function voiceFxFor(agentId: string): VoiceFx | undefined {
  return voiceFx.get(agentId)
}
