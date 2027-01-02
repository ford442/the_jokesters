/** Linear magnitude spectrogram as OpenVoice V2 expects it (22.05 kHz, 1024-point Hann, hop 256). */
import { fft } from '../embeddings/fbank'

const FFT = 1024
const HOP = 256
export const SPEC_BINS = FFT / 2 + 1

/** `frames × SPEC_BINS` magnitudes. Throws when the clip is shorter than one hop. */
export function spectrogram(pcm: Float32Array): { data: Float32Array; frames: number } {
  const pad = (FFT - HOP) / 2
  const frames = Math.floor(pcm.length / HOP)
  if (pcm.length <= pad) throw new Error('Audio clip is too short to convert')
  // Reflect padding, without repeating the edge sample.
  const at = (i: number) => pcm[i < 0 ? -i : i >= pcm.length ? 2 * (pcm.length - 1) - i : i]
  const window = Float64Array.from({ length: FFT }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT))
  const data = new Float32Array(frames * SPEC_BINS)
  const re = new Float64Array(FFT)
  const im = new Float64Array(FFT)
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < FFT; i++) re[i] = at(f * HOP - pad + i) * window[i]
    im.fill(0)
    fft(re, im)
    for (let k = 0; k < SPEC_BINS; k++) data[f * SPEC_BINS + k] = Math.sqrt(re[k] * re[k] + im[k] * im[k] + 1e-6)
  }
  return { data, frames }
}

/** Row-major `rows × cols` → `cols × rows`. */
export function transpose(data: Float32Array, rows: number, cols: number): Float32Array {
  const out = new Float32Array(data.length)
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out[c * rows + r] = data[r * cols + c]
  return out
}
