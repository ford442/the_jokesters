/**
 * Uno Secundo: rough fundamental-frequency estimate from a mic sample, used to pick the hosted
 * Supertonic style closest to the viewer's voice. Supertonic only ships four styles (M1/M2/F1/F2),
 * so this is a nearest-match, not cloning — the raw sample is kept in the profile for a future
 * voice-cloning backend.
 */
import type { SupertonicStyleId } from '../audio/voiceMap'

/** Autocorrelation pitch (Hz) of one frame, or null when the frame is silent/unvoiced. */
export function estimatePitchHz(frame: Float32Array, sampleRate: number): number | null {
  let rms = 0
  for (let i = 0; i < frame.length; i++) rms += frame[i] * frame[i]
  rms = Math.sqrt(rms / frame.length)
  if (rms < 0.01) return null

  const minLag = Math.floor(sampleRate / 400) // 400 Hz ceiling
  const maxLag = Math.min(Math.floor(sampleRate / 60), frame.length - 1) // 60 Hz floor
  let bestLag = -1
  let best = 0
  let zero = 0
  for (let i = 0; i < frame.length; i++) zero += frame[i] * frame[i]
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0
    for (let i = 0; i + lag < frame.length; i++) sum += frame[i] * frame[i + lag]
    if (sum > best) {
      best = sum
      bestLag = lag
    }
  }
  if (bestLag < 0 || best / zero < 0.3) return null
  return sampleRate / bestLag
}

/** Median pitch over a whole mono buffer (2048-sample frames, 50% hop). */
export function medianPitchHz(samples: Float32Array, sampleRate: number): number | null {
  const size = 2048
  const pitches: number[] = []
  for (let start = 0; start + size <= samples.length; start += size / 2) {
    const p = estimatePitchHz(samples.subarray(start, start + size), sampleRate)
    if (p !== null) pitches.push(p)
  }
  if (pitches.length < 3) return null
  pitches.sort((a, b) => a - b)
  return pitches[Math.floor(pitches.length / 2)]
}

/** Nearest hosted style: deep (<120 Hz) M2, male M1, higher F2, high F1. */
export function styleForPitch(hz: number | null): SupertonicStyleId | null {
  if (hz === null) return null
  if (hz < 120) return 'M2'
  if (hz < 165) return 'M1'
  if (hz < 210) return 'F2'
  return 'F1'
}
