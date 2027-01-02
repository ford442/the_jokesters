/**
 * Pitch tracking and formant-safe pitch shifting (TD-PSOLA) for speech.
 *
 * Shifting by playback rate would move the formants too, which makes the voice sound like a
 * different (smaller or bigger) person — see docs/VOICE_CLONING_SPIKE.md. PSOLA re-spaces the
 * glottal pulses instead: pitch changes, timbre and timing stay.
 */

const MIN_HZ = 60
const MAX_HZ = 400
/** Below this periodicity (0–1) a frame counts as unvoiced. */
const VOICED_ABOVE = 0.5
const SILENCE_RMS = 0.01
/** The tracker needs no more bandwidth than this; input is decimated towards it. */
const TRACK_RATE = 11025
const FRAME_SEC = 0.05
const HOP_SEC = 0.01

/** Pitch (Hz) of one frame by normalised autocorrelation, or null when silent or unvoiced. */
export function estimatePitchHz(frame: Float32Array, sampleRate: number): number | null {
  const n = frame.length
  const energy = new Float64Array(n + 1)
  for (let i = 0; i < n; i++) energy[i + 1] = energy[i] + frame[i] * frame[i]
  if (Math.sqrt(energy[n] / n) < SILENCE_RMS) return null

  const minLag = Math.max(2, Math.floor(sampleRate / MAX_HZ))
  const maxLag = Math.min(Math.ceil(sampleRate / MIN_HZ), Math.floor(n / 2))
  const score = new Float64Array(maxLag + 2)
  let best = 0
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let sum = 0
    for (let i = 0; i + lag < n; i++) sum += frame[i] * frame[i + lag]
    score[lag] = sum / Math.sqrt(energy[n - lag] * (energy[n] - energy[lag]) + 1e-12)
    if (lag >= minLag && lag <= maxLag) best = Math.max(best, score[lag])
  }
  if (best < VOICED_ABOVE) return null
  // Every multiple of the period scores about as high as the period itself: take the first peak.
  for (let lag = minLag; lag <= maxLag; lag++) {
    const [a, b, c] = [score[lag - 1], score[lag], score[lag + 1]]
    if (b < 0.85 * best || b < a || b < c) continue
    const curve = a - 2 * b + c
    return sampleRate / (lag + (curve < 0 ? (a - c) / (2 * curve) : 0))
  }
  return null
}

/** Pitch every 10 ms (null = unvoiced). */
export function trackPitch(samples: Float32Array, sampleRate: number): (number | null)[] {
  const step = Math.max(1, Math.floor(sampleRate / TRACK_RATE))
  const low = new Float32Array(Math.floor(samples.length / step))
  for (let i = 0; i < low.length; i++) {
    let sum = 0
    for (let j = 0; j < step; j++) sum += samples[i * step + j]
    low[i] = sum / step
  }
  const rate = sampleRate / step
  const size = Math.round(rate * FRAME_SEC)
  const track: (number | null)[] = []
  for (let t = 0; t * HOP_SEC * rate + size <= low.length; t++) {
    const start = Math.round(t * HOP_SEC * rate)
    track.push(estimatePitchHz(low.subarray(start, start + size), rate))
  }
  return track
}

/** Raise (`ratio` > 1) or lower the pitch, keeping duration and formants. */
export function shiftPitch(samples: Float32Array, sampleRate: number, ratio: number): Float32Array {
  const track = trackPitch(samples, sampleRate)
  if (ratio === 1 || !track.some((hz) => hz !== null)) return samples
  const n = samples.length
  const pitchAt = (pos: number) => track[Math.max(0, Math.min(track.length - 1, Math.round((pos / sampleRate - FRAME_SEC / 2) / HOP_SEC)))]

  // Analysis marks: one per glottal pulse where voiced, every 10 ms elsewhere.
  const marks: { pos: number; period: number; voiced: boolean }[] = []
  for (let pos = 0; pos < n; ) {
    const hz = pitchAt(pos)
    const period = Math.round(sampleRate / (hz ?? 100))
    const previous = marks.at(-1)
    if (hz !== null) {
      // Snap to the waveform peak; the first pulse of a voiced stretch may be anywhere in a period.
      const reach = previous?.voiced ? Math.round(period * 0.2) : Math.round(period / 2)
      let peak = pos
      for (let i = Math.max(0, pos - reach); i <= Math.min(n - 1, pos + reach); i++) if (samples[i] > samples[peak]) peak = i
      pos = Math.max(peak, (previous?.pos ?? -1) + 1)
    }
    marks.push({ pos, period, voiced: hz !== null })
    pos += period
  }

  // Synthesis: re-space the pulses, each a two-period Hann grain of the nearest analysis mark.
  const out = new Float32Array(n)
  const weight = new Float32Array(n)
  let nearest = 0
  for (let at = marks[0].pos; at < n; ) {
    while (nearest + 1 < marks.length && Math.abs(marks[nearest + 1].pos - at) <= Math.abs(marks[nearest].pos - at)) nearest++
    const { pos, period, voiced } = marks[nearest]
    const centre = Math.round(at)
    for (let k = -period + 1; k < period; k++) {
      const from = pos + k
      const to = centre + k
      if (from < 0 || from >= n || to < 0 || to >= n) continue
      const w = 0.5 + 0.5 * Math.cos((Math.PI * k) / period)
      out[to] += w * samples[from]
      weight[to] += w
    }
    at += voiced ? period / ratio : period
  }
  for (let i = 0; i < n; i++) out[i] /= Math.max(weight[i], 0.1)
  return out
}
