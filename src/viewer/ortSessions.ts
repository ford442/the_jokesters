/**
 * onnxruntime-web sessions for the viewer's model workers. ORT stays on WASM: the models are
 * small, and WebGPU memory belongs to the LLM.
 */
import type * as Ort from 'onnxruntime-web'
import { wasmThreadCount } from '../utils/crossOriginIsolation'

let ortModule: Promise<typeof Ort> | null = null
const sessions = new Map<string, Promise<Ort.InferenceSession>>()

/** The first call decides the thread cap for this worker. */
export function loadOrt(wasmPath: string, maxThreads: number): Promise<typeof Ort> {
  return (ortModule ??= import('onnxruntime-web').then((ort) => {
    ort.env.wasm.numThreads = wasmThreadCount(self.crossOriginIsolated === true, navigator.hardwareConcurrency ?? 1, maxThreads)
    ort.env.wasm.proxy = false
    ort.env.wasm.wasmPaths = wasmPath
    ort.env.logLevel = 'error'
    return ort
  }))
}

export function session(ort: typeof Ort, url: string): Promise<Ort.InferenceSession> {
  let s = sessions.get(url)
  if (!s) {
    s = (async () => {
      const resp = await fetch(url)
      if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`)
      return ort.InferenceSession.create(new Uint8Array(await resp.arrayBuffer()), { executionProviders: ['wasm'] })
    })()
    sessions.set(url, s)
    // A failed download must not stick: the next request tries again.
    s.catch(() => sessions.delete(url))
  }
  return s
}
