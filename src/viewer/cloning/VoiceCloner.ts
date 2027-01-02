/**
 * Main-thread side of the voice cloning worker. Imported lazily by `DoubleVoice`, so neither this
 * chunk nor the 34 MB of models load unless the double is about to speak in a recorded voice.
 */
import { getOrtWasmBaseUrl } from '../../audio/ortWasmPath'
import { decodeAudio, resampleAudio } from '../decodeAudio'
import { WorkerRpc } from '../workerRpc'
import type { CloneJob } from './clone.worker'
import { CLONE_SAMPLE_RATE } from './cloningModels'

export interface Cloner {
  /** Resolves once both models are ready to run. */
  load(): Promise<void>
  /** Voice print of the person speaking in a recorded sample. */
  print(sample: Blob): Promise<Float32Array>
  /** The same words, spoken by the person with this voice print. */
  convert(audio: Float32Array, sampleRate: number, target: Float32Array): Promise<{ audioData: Float32Array; sampleRate: number }>
  dispose(): void
}

export class VoiceCloner implements Cloner {
  // Keep `new URL(...)` inlined: Vite only bundles the worker when it sees this exact pattern.
  private rpc = new WorkerRpc<CloneJob>(
    new Worker(new URL('./clone.worker.ts', import.meta.url), { type: 'module', name: 'jokesters-voice-clone' }),
    'Voice cloning',
  )
  private wasmPath = getOrtWasmBaseUrl()

  async load(): Promise<void> {
    await this.rpc.request({ kind: 'load', wasmPath: this.wasmPath })
  }

  async print(sample: Blob): Promise<Float32Array> {
    const pcm = await decodeAudio(sample, CLONE_SAMPLE_RATE)
    return (await this.rpc.request({ kind: 'print', pcm, wasmPath: this.wasmPath }))!
  }

  async convert(audio: Float32Array, sampleRate: number, target: Float32Array): Promise<{ audioData: Float32Array; sampleRate: number }> {
    const pcm = await resampleAudio(audio, sampleRate, CLONE_SAMPLE_RATE)
    return { audioData: (await this.rpc.request({ kind: 'convert', pcm, target, wasmPath: this.wasmPath }))!, sampleRate: CLONE_SAMPLE_RATE }
  }

  dispose(): void {
    this.rpc.dispose()
  }
}
