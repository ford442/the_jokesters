/**
 * Kaldi-style log-mel filterbank (80 bins, 25 ms / 10 ms frames at 16 kHz), mean-normalised over
 * the clip — the input WeSpeaker models are trained on.
 */

export const FBANK_SAMPLE_RATE = 16000
export const FBANK_BINS = 80
const FRAME = 400
const HOP = 160
const FFT = 512
const PREEMPHASIS = 0.97
const LOW_HZ = 20
const LOG_FLOOR = 1.192092955078125e-7

const mel = (hz: number) => 1127 * Math.log(1 + hz / 700)

/** Triangular mel weights: `FBANK_BINS` rows of `FFT / 2` power-spectrum bins. */
function melFilters(): Float64Array[] {
  const lo = mel(LOW_HZ)
  const step = (mel(FBANK_SAMPLE_RATE / 2) - lo) / (FBANK_BINS + 1)
  return Array.from({ length: FBANK_BINS }, (_, b) => {
    const left = lo + b * step
    const row = new Float64Array(FFT / 2)
    for (let k = 0; k < row.length; k++) {
      const m = mel((k * FBANK_SAMPLE_RATE) / FFT)
      row[k] = Math.max(0, Math.min((m - left) / step, (left + 2 * step - m) / step))
    }
    return row
  })
}

/** In-place radix-2 FFT. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]]
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len
    for (let k = 0; k < len / 2; k++) {
      const c = Math.cos(ang * k)
      const s = Math.sin(ang * k)
      for (let i = k; i < n; i += len) {
        const j = i + len / 2
        const tr = re[j] * c - im[j] * s
        const ti = re[j] * s + im[j] * c
        re[j] = re[i] - tr
        im[j] = im[i] - ti
        re[i] += tr
        im[i] += ti
      }
    }
  }
}

/** `frames × FBANK_BINS` features, or null when the clip is shorter than one frame. */
export function fbank(pcm: Float32Array): { data: Float32Array; frames: number } | null {
  const frames = Math.floor((pcm.length - FRAME) / HOP) + 1
  if (frames < 1) return null
  const filters = melFilters()
  const window = Float64Array.from({ length: FRAME }, (_, i) => 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (FRAME - 1)))
  const data = new Float32Array(frames * FBANK_BINS)
  const sums = new Float64Array(FBANK_BINS)
  const re = new Float64Array(FFT)
  const im = new Float64Array(FFT)
  for (let f = 0; f < frames; f++) {
    re.fill(0)
    im.fill(0)
    let mean = 0
    for (let i = 0; i < FRAME; i++) mean += pcm[f * HOP + i] / FRAME
    for (let i = 0; i < FRAME; i++) re[i] = (pcm[f * HOP + i] - mean) * 32768 // 16-bit scale
    for (let i = FRAME - 1; i > 0; i--) re[i] -= PREEMPHASIS * re[i - 1]
    re[0] *= 1 - PREEMPHASIS
    for (let i = 0; i < FRAME; i++) re[i] *= window[i]
    fft(re, im)
    for (let b = 0; b < FBANK_BINS; b++) {
      let energy = 0
      const row = filters[b]
      for (let k = 0; k < row.length; k++) if (row[k]) energy += row[k] * (re[k] * re[k] + im[k] * im[k])
      const v = Math.log(Math.max(energy, LOG_FLOOR))
      data[f * FBANK_BINS + b] = v
      sums[b] += v
    }
  }
  for (let i = 0; i < data.length; i++) data[i] -= sums[i % FBANK_BINS] / frames
  return { data, frames }
}
