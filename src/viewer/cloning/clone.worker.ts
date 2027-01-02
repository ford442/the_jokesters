/**
 * OpenVoice V2 tone conversion on onnxruntime-web (WASM), off the main thread. Spawned by
 * `VoiceCloner`; audio comes in at `CLONE_SAMPLE_RATE` and never leaves the device.
 */
import { loadOrt, session } from '../ortSessions'
import type { WorkerReply } from '../workerRpc'
import { CLONE_MAX_THREADS, VOICE_CONVERTER_URL, VOICE_PRINT_DIM, VOICE_PRINT_MODEL_URL } from './cloningModels'
import { SPEC_BINS, spectrogram, transpose } from './spectrogram'

export type CloneJob = { wasmPath: string } & (
  /** Download and start both models. */
  | { kind: 'load' }
  | { kind: 'print'; pcm: Float32Array }
  /** Re-voice `pcm` as the speaker with this voice print. */
  | { kind: 'convert'; pcm: Float32Array; target: Float32Array }
)

/** Channels of the converter's noise input. */
const NOISE_CHANNELS = 192

function gaussian(n: number): Float32Array {
  return Float32Array.from({ length: n }, () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random()))
}

async function handle(job: CloneJob): Promise<Float32Array | null> {
  const ort = await loadOrt(job.wasmPath, CLONE_MAX_THREADS)
  const tensor = (data: Float32Array, dims: number[]) => new ort.Tensor('float32', data, dims)
  const encoder = await session(ort, VOICE_PRINT_MODEL_URL)
  if (job.kind === 'load') {
    await session(ort, VOICE_CONVERTER_URL)
    return null
  }

  const { data, frames } = spectrogram(job.pcm)
  const print = (await encoder.run({ spec: tensor(data, [1, frames, SPEC_BINS]) })).se.data as Float32Array
  if (job.kind === 'print') return print

  const converter = await session(ort, VOICE_CONVERTER_URL)
  const out = await converter.run({
    spec: tensor(transpose(data, frames, SPEC_BINS), [1, SPEC_BINS, frames]),
    noise: tensor(gaussian(NOISE_CHANNELS * frames), [1, NOISE_CHANNELS, frames]),
    src_se: tensor(print, [1, VOICE_PRINT_DIM, 1]),
    tgt_se: tensor(job.target, [1, VOICE_PRINT_DIM, 1]),
  })
  return out.wav.data as Float32Array
}

self.onmessage = async ({ data: req }: MessageEvent<CloneJob & { id: number }>) => {
  let reply: WorkerReply
  try {
    reply = { id: req.id, vector: await handle(req) }
  } catch (e) {
    reply = { id: req.id, error: e instanceof Error ? e.message : String(e) }
  }
  self.postMessage(reply)
}
