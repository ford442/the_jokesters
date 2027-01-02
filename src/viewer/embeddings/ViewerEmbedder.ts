/**
 * Main-thread side of the embedding worker. Imported lazily by `ViewerHub`, so neither this chunk
 * nor the worker and its models load unless a mode asks for an embedding.
 */
import { getOrtWasmBaseUrl } from '../../audio/ortWasmPath'
import { decodeAudio } from '../decodeAudio'
import { WorkerRpc } from '../workerRpc'
import type { EmbedJob } from './embed.worker'
import { FBANK_SAMPLE_RATE } from './fbank'

export interface Embedder {
  /** Identity embedding of the main face in the photo; null when no face is visible. */
  embedFace(dataUrl: string): Promise<Float32Array | null>
  /** Speaker embedding of a recorded voice sample; null when it is too short. */
  embedVoice(sample: Blob): Promise<Float32Array | null>
  dispose(): void
}

export class ViewerEmbedder implements Embedder {
  // Keep `new URL(...)` inlined: Vite only bundles the worker when it sees this exact pattern.
  private rpc = new WorkerRpc<EmbedJob>(
    new Worker(new URL('./embed.worker.ts', import.meta.url), { type: 'module', name: 'jokesters-viewer-embed' }),
    'Embedding',
  )
  private wasmPath = getOrtWasmBaseUrl()

  embedFace(dataUrl: string): Promise<Float32Array | null> {
    return this.rpc.request({ kind: 'face', dataUrl, wasmPath: this.wasmPath })
  }

  async embedVoice(sample: Blob): Promise<Float32Array | null> {
    return this.rpc.request({ kind: 'voice', pcm: await decodeAudio(sample, FBANK_SAMPLE_RATE), wasmPath: this.wasmPath })
  }

  dispose(): void {
    this.rpc.dispose()
  }
}
