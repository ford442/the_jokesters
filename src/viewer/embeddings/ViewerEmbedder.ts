/**
 * Main-thread side of the embedding worker. Imported lazily by `ViewerHub`, so neither this chunk
 * nor the worker and its models load unless a mode asks for an embedding.
 */
import { getOrtWasmBaseUrl } from '../../audio/ortWasmPath'
import type { EmbedRequest, EmbedResponse } from './embed.worker'
import { FBANK_SAMPLE_RATE } from './fbank'

export interface Embedder {
  /** Identity embedding of the main face in the photo; null when no face is visible. */
  embedFace(dataUrl: string): Promise<Float32Array | null>
  /** Speaker embedding of a recorded voice sample; null when it is too short. */
  embedVoice(sample: Blob): Promise<Float32Array | null>
  dispose(): void
}

type Job = { kind: 'face'; dataUrl: string } | { kind: 'voice'; pcm: Float32Array }

/** Decode any recorded format to 16 kHz mono (decodeAudioData resamples to the context's rate). */
async function decodeVoice(sample: Blob): Promise<Float32Array> {
  const ctx = new OfflineAudioContext(1, 1, FBANK_SAMPLE_RATE)
  return (await ctx.decodeAudioData(await sample.arrayBuffer())).getChannelData(0)
}

export class ViewerEmbedder implements Embedder {
  // Keep `new URL(...)` inlined: Vite only bundles the worker when it sees this exact pattern.
  private worker = new Worker(new URL('./embed.worker.ts', import.meta.url), { type: 'module', name: 'jokesters-viewer-embed' })
  private pending = new Map<number, { resolve: (v: Float32Array | null) => void; reject: (e: Error) => void }>()
  private nextId = 0
  private closed: Error | null = null

  constructor() {
    this.worker.onmessage = ({ data }: MessageEvent<EmbedResponse>) => {
      const job = this.pending.get(data.id)
      this.pending.delete(data.id)
      if ('error' in data) job?.reject(new Error(data.error))
      else job?.resolve(data.vector)
    }
    this.worker.onerror = (e) => this.close(new Error(`Embedding worker failed: ${e.message || 'could not start'}`))
  }

  embedFace(dataUrl: string): Promise<Float32Array | null> {
    return this.request({ kind: 'face', dataUrl })
  }

  async embedVoice(sample: Blob): Promise<Float32Array | null> {
    return this.request({ kind: 'voice', pcm: await decodeVoice(sample) })
  }

  private request(job: Job): Promise<Float32Array | null> {
    if (this.closed) return Promise.reject(this.closed)
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      this.pending.set(id, { resolve, reject })
      const message: EmbedRequest = { ...job, id, wasmPath: getOrtWasmBaseUrl() }
      this.worker.postMessage(message)
    })
  }

  private close(reason: Error): void {
    this.closed ??= reason
    this.worker.terminate()
    for (const job of this.pending.values()) job.reject(reason)
    this.pending.clear()
  }

  dispose(): void {
    this.close(new Error('Embedding worker released'))
  }
}
