/**
 * Uno Secundo: measure the viewer's voice in a mic sample (pitch, speaking rate) and match it with
 * the nearest hosted Supertonic style plus a pitch shift and a speed.
 */
import { trackPitch } from '../audio/pitch'
import { SUPERTONIC_STYLE_IDS, type SupertonicStyleId } from '../audio/voiceMap'

/** What the hosted styles sound like at speed 1, measured with the two functions below. */
const STYLE_VOICES: Record<SupertonicStyleId, { pitchHz: number; rate: number }> = {
  M1: { pitchHz: 124, rate: 4.2 },
  M2: { pitchHz: 90, rate: 4.0 },
  F1: { pitchHz: 174, rate: 3.6 },
  F2: { pitchHz: 219, rate: 4.9 },
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** Median pitch over a whole mono buffer, or null when hardly any of it is voiced. */
export function medianPitchHz(samples: Float32Array, sampleRate: number): number | null {
  const voiced = trackPitch(samples, sampleRate).filter((hz) => hz !== null).sort((a, b) => a - b)
  return voiced.length < 10 ? null : voiced[Math.floor(voiced.length / 2)]
}

/**
 * Syllables per second of speech (pauses excluded), or null when there is too little speech.
 * Counts loudness peaks with a dip between them, as in de Jong & Wempe's syllable-nuclei method.
 */
export function speakingRate(samples: Float32Array, sampleRate: number): number | null {
  const hop = Math.round(sampleRate * 0.01)
  const half = Math.round(sampleRate * 0.02)
  const frames = Math.floor(samples.length / hop)
  const db = new Float32Array(frames)
  for (let f = 0; f < frames; f++) {
    let sum = 0
    const start = Math.max(0, f * hop - half)
    const end = Math.min(samples.length, f * hop + half)
    for (let i = start; i < end; i++) sum += samples[i] * samples[i]
    db[f] = 10 * Math.log10(sum / (end - start) + 1e-10)
  }
  const sorted = [...db].sort((a, b) => a - b)
  const loud = sorted[Math.floor(frames * 0.95)]
  const threshold = loud - 25
  const pitch = trackPitch(samples, sampleRate)

  let syllables = 0
  let dip = -Infinity // lowest level since the last peak
  let peak = -Infinity
  let speech = 0
  let pause = 0
  for (let f = 0; f < frames; f++) {
    if (db[f] > threshold) { speech += 1 + (pause <= 20 ? pause : 0); pause = 0 } else if (speech) pause++
    // A nucleus: a voiced local maximum at least 2 dB above the dips on both sides.
    const voiced = pitch[Math.max(0, f - 2)] != null
    if (db[f] > peak && db[f] > threshold && voiced && db[f] - dip >= 2) peak = db[f]
    if (peak > -Infinity && peak - db[f] >= 2) { syllables++; peak = -Infinity; dip = db[f] }
    if (peak === -Infinity) dip = dip === -Infinity ? db[f] : Math.min(dip, db[f])
  }
  return speech < 100 || syllables < 4 ? null : syllables / (speech / 100)
}

/** Hosted style whose own pitch is nearest. */
export function styleForPitch(hz: number | null): SupertonicStyleId | null {
  if (hz === null) return null
  const distance = (s: SupertonicStyleId) => Math.abs(Math.log(hz / STYLE_VOICES[s].pitchHz))
  return [...SUPERTONIC_STYLE_IDS].sort((a, b) => distance(a) - distance(b))[0]
}

export interface VoiceMatch {
  style: SupertonicStyleId
  /** Pitch ratio to apply to the style's audio. */
  pitch: number
  /** Speaking speed to ask the TTS for. */
  speed: number
}

/** How to make Supertonic speak like the measured voice; null when no voice was measured. */
export function matchVoice(voice: { pitchHz?: number; rate?: number }): VoiceMatch | null {
  const style = styleForPitch(voice.pitchHz ?? null)
  if (!style) return null
  const own = STYLE_VOICES[style]
  const pitch = clamp(voice.pitchHz! / own.pitchHz, 0.8, 1.25)
  return {
    style,
    // Half a semitone is not worth the processing.
    pitch: Math.abs(pitch - 1) < 0.03 ? 1 : pitch,
    // Square root: a 5 s sample gives a noisy rate, so go only halfway towards it.
    speed: voice.rate ? clamp(Math.sqrt(voice.rate / own.rate), 0.85, 1.2) : 1,
  }
}
