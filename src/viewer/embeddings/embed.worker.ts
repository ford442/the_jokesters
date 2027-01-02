/**
 * Face and speaker embeddings on onnxruntime-web (WASM), off the main thread so the stage keeps
 * rendering. Photos and audio arrive from the page and only vectors go back; the only network
 * traffic is the model download.
 *
 * Spawned by `ViewerEmbedder`.
 */
import type * as Ort from 'onnxruntime-web'
import { loadOrt, session } from '../ortSessions'
import type { WorkerReply } from '../workerRpc'
import { FACE_DETECTOR_URL, FACE_RECOGNIZER_URL, SPEAKER_MODEL_URL } from './embeddingModels'
import { alignFace, detectorInput, DETECTOR_SIZE, FACE_SIZE, pickMainFace, type RgbaImage } from './faceGeometry'
import { fbank, FBANK_BINS } from './fbank'

export type EmbedJob = { wasmPath: string } & (
  | { kind: 'face'; dataUrl: string }
  | { kind: 'voice'; pcm: Float32Array }
)

const MAX_THREADS = 2

async function run(s: Ort.InferenceSession, input: Ort.Tensor): Promise<Record<string, Float32Array>> {
  const out = await s.run({ [s.inputNames[0]]: input })
  return Object.fromEntries(s.outputNames.map((n) => [n, out[n].data as Float32Array]))
}

/** Decode into the detector's square, top-left aligned and never enlarged (padding is black). */
async function decodePhoto(dataUrl: string): Promise<RgbaImage> {
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob())
  const scale = Math.min(1, DETECTOR_SIZE / Math.max(bitmap.width, bitmap.height))
  const ctx = new OffscreenCanvas(DETECTOR_SIZE, DETECTOR_SIZE).getContext('2d')!
  ctx.fillRect(0, 0, DETECTOR_SIZE, DETECTOR_SIZE)
  ctx.drawImage(bitmap, 0, 0, bitmap.width * scale, bitmap.height * scale)
  bitmap.close()
  return ctx.getImageData(0, 0, DETECTOR_SIZE, DETECTOR_SIZE)
}

async function embedFace(ort: typeof Ort, dataUrl: string): Promise<Float32Array | null> {
  const [detector, recognizer, img] = await Promise.all([
    session(ort, FACE_DETECTOR_URL),
    session(ort, FACE_RECOGNIZER_URL),
    decodePhoto(dataUrl),
  ])
  const face = pickMainFace(await run(detector, new ort.Tensor('float32', detectorInput(img), [1, 3, DETECTOR_SIZE, DETECTOR_SIZE])))
  if (!face) return null
  const aligned = new ort.Tensor('float32', alignFace(img, face.landmarks), [1, 3, FACE_SIZE, FACE_SIZE])
  return (await run(recognizer, aligned))[recognizer.outputNames[0]]
}

async function embedVoice(ort: typeof Ort, pcm: Float32Array): Promise<Float32Array | null> {
  const features = fbank(pcm)
  if (!features) return null
  const model = await session(ort, SPEAKER_MODEL_URL)
  return (await run(model, new ort.Tensor('float32', features.data, [1, features.frames, FBANK_BINS])))[model.outputNames[0]]
}

self.onmessage = async ({ data: req }: MessageEvent<EmbedJob & { id: number }>) => {
  let reply: WorkerReply
  try {
    const ort = await loadOrt(req.wasmPath, MAX_THREADS)
    reply = { id: req.id, vector: req.kind === 'face' ? await embedFace(ort, req.dataUrl) : await embedVoice(ort, req.pcm) }
  } catch (e) {
    reply = { id: req.id, error: e instanceof Error ? e.message : String(e) }
  }
  self.postMessage(reply)
}
