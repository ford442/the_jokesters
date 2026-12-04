/**
 * Transformers.js inference lives entirely in a dedicated Worker, including WASM
 * prefill/decode, so a CPU fallback cannot starve the stage or the Stop button.
 */
import type { LLMEngine, ChatMessage, GenerationOptions, GenerationUsage, InitProgressReport, UnifiedModelConfig, EngineContextInfo } from './LLMEngine'
import { DEFAULT_CONTEXT_WINDOW_SIZE } from './LLMEngine'
import type { ChatStreamEvent } from './streamEvents'
import { VPS_STORAGE_ORIGIN } from '../config/models'
import { isTransformersCpuDevice, type TransformersDevice } from './engineSelection'
import type { TransformersWorkerRequest, TransformersWorkerResponse, TransformersWorkerResult } from './worker/transformersWorkerProtocol'

export type { TransformersEngineConfig } from './LLMEngine'

interface Pending {
  resolve: (result: TransformersWorkerResult) => void
  reject: (error: Error) => void
  progress?: (report: InitProgressReport) => void
  chunk?: (text: string) => void
  usage?: (usage: GenerationUsage) => void
}

interface WorkerSession {
  worker: Worker
  pending: Map<number, Pending>
  disposed?: boolean
}

interface ActiveGeneration {
  id: number
  done: Promise<unknown>
  cancel: () => void
  interruption?: Promise<void>
}

function spawnWorker(): Worker {
  // Vite requires the URL inline to emit a JS worker chunk, not a raw .ts asset.
  return new Worker(new URL('./worker/transformers.worker.ts', import.meta.url), {
    type: 'module',
    name: 'jokesters-transformers',
  })
}

async function bounded(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export class TransformersEngineAdapter implements LLMEngine {
  readonly id = 'transformers'
  readonly name = 'Transformers.js (ONNX/WebGPU)'
  readonly supportsWebGPU = true

  private config: UnifiedModelConfig | null = null
  private onProgress?: (report: InitProgressReport) => void
  private session: WorkerSession | null = null
  private initialized = false
  private resolvedDevice: TransformersDevice | null = null
  private nextId = 0
  private revision = 0
  private generationRevision = 0
  private active: ActiveGeneration | null = null
  private readonly deviceOverride?: TransformersDevice
  private readonly createWorker: () => Worker

  constructor(options: { device?: TransformersDevice; createWorker?: () => Worker } = {}) {
    this.deviceOverride = options.device
    this.createWorker = options.createWorker ?? spawnWorker
  }

  async initialize(modelConfig: UnifiedModelConfig, onProgress?: (report: InitProgressReport) => void): Promise<void> {
    if (!modelConfig.transformers) throw new Error('Model config missing transformers configuration')
    const revision = ++this.revision
    await this.release()
    if (revision !== this.revision) throw new Error('Transformers initialization cancelled')
    this.config = modelConfig
    this.onProgress = onProgress
    const session: WorkerSession = { worker: this.createWorker(), pending: new Map() }
    this.session = session
    session.worker.onmessage = (event: MessageEvent<TransformersWorkerResponse>) => {
      if (this.session !== session) return
      const response = event.data
      const pending = session.pending.get(response.id)
      if (!pending) return
      switch (response.type) {
        case 'progress': pending.progress?.(response.report); return
        case 'chunk': pending.chunk?.(response.text); return
        case 'usage': pending.usage?.(response.usage); return
        case 'result':
          session.pending.delete(response.id)
          pending.resolve(response.result)
          return
        case 'error': {
          session.pending.delete(response.id)
          const error = new Error(response.error.message)
          error.name = response.error.name
          if (response.error.stack) error.stack = response.error.stack
          pending.reject(error)
        }
      }
    }
    session.worker.onerror = (event) => this.drop(session, new Error(`Transformers worker failed: ${event.message}`))
    session.worker.onmessageerror = () => this.drop(session, new Error('Transformers worker message could not be deserialized'))
    try {
      const result = await this.request(session, {
        type: 'initialize', id: ++this.nextId, config: modelConfig.transformers,
        name: modelConfig.name, deviceOverride: this.deviceOverride, mirrorOrigin: VPS_STORAGE_ORIGIN,
      }, { progress: onProgress })
      if (this.session !== session) throw new Error('Transformers initialization cancelled')
      if (result.kind !== 'initialized') throw new Error('Invalid Transformers initialization response')
      this.resolvedDevice = result.device
      this.initialized = true
    } catch (error) {
      this.drop(session, error instanceof Error ? error : new Error(String(error)))
      throw error
    }
  }

  async *chat(messages: ChatMessage[], options: GenerationOptions): AsyncGenerator<ChatStreamEvent> {
    if (this.active) throw new Error('Generation already in progress')
    const generationRevision = this.generationRevision
    // A hard interrupt releases a blocked WASM worker. Reload from cache on the next turn.
    if (!this.session && this.config) {
      try {
        await this.initialize(this.config, this.onProgress)
      } catch (error) {
        if (generationRevision !== this.generationRevision) return
        throw error
      }
    }
    if (generationRevision !== this.generationRevision) return
    const session = this.session
    if (!session || !this.initialized) throw new Error('Engine not initialized')
    if (this.active) throw new Error('Generation already in progress')
    const chunks: string[] = []
    let finished = false
    let cancelled = false
    let failure: Error | undefined
    let wake: (() => void) | undefined
    const id = ++this.nextId
    const done = this.request(session, {
      type: 'generate', id, messages,
      options: {
        max_tokens: options.max_tokens, temperature: options.temperature,
        top_p: options.top_p, repetition_penalty: options.repetition_penalty,
      },
    }, {
      chunk: text => { if (!cancelled) chunks.push(text); wake?.() },
      usage: usage => { if (!cancelled) options.onUsage?.(usage) },
    }).then(
      () => { finished = true; wake?.() },
      (error: Error) => { failure = error; finished = true; wake?.() },
    )
    const active = { id, done, cancel: () => { cancelled = true; chunks.length = 0; wake?.() } }
    this.active = active
    try {
      while (!cancelled) {
        if (chunks.length) {
          yield chunks.shift()!
        } else if (finished) {
          if (failure) throw failure
          break
        } else {
          await new Promise<void>(resolve => { wake = resolve })
          wake = undefined
        }
      }
    } finally {
      if (this.active === active) {
        if (!finished) await this.interrupt()
        this.active = null
      }
    }
  }

  async interrupt(): Promise<void> {
    ++this.generationRevision
    const active = this.active
    const session = this.session
    if (!active) {
      ++this.revision
      if (session && !this.initialized) this.drop(session, new Error('Transformers initialization interrupted'))
      return
    }
    if (!session) return
    active.interruption ??= this.stopGeneration(session, active)
    await active.interruption
  }

  private async stopGeneration(session: WorkerSession, active: ActiveGeneration): Promise<void> {
    active.cancel()
    const interrupt = this.request(session, { type: 'interrupt', id: ++this.nextId, generationId: active.id })
    // A worker cannot receive interrupt while blocked in synchronous CPU/WASM code.
    if (!await bounded(Promise.allSettled([interrupt, active.done]), 500)) {
      this.drop(session, new Error('Transformers generation interrupted'))
    }
    if (this.active === active) this.active = null
  }

  async terminate(): Promise<void> {
    ++this.revision
    ++this.generationRevision
    await this.release()
  }

  private async release(): Promise<void> {
    const session = this.session
    const wasInitialized = this.initialized
    this.config = null
    this.onProgress = undefined
    this.active?.cancel()
    this.active = null
    this.initialized = false
    this.resolvedDevice = null
    if (!session) return
    if (wasInitialized) {
      // Cooperative generations stop first; blocked WASM is killed after the bound.
      await bounded(this.request(session, { type: 'dispose', id: ++this.nextId }), 1000)
    }
    this.drop(session, new Error('Transformers worker terminated'))
  }

  private request(session: WorkerSession, request: TransformersWorkerRequest, callbacks: Pick<Pending, 'chunk' | 'progress' | 'usage'> = {}): Promise<TransformersWorkerResult> {
    if (session.disposed) return Promise.reject(new Error('Transformers worker terminated'))
    return new Promise((resolve, reject) => {
      session.pending.set(request.id, { resolve, reject, ...callbacks })
      try {
        session.worker.postMessage(request)
      } catch (error) {
        this.drop(session, error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private drop(session: WorkerSession, error: Error): void {
    if (session.disposed) return
    session.disposed = true
    session.worker.onmessage = null
    session.worker.onerror = null
    session.worker.onmessageerror = null
    session.worker.terminate()
    for (const pending of session.pending.values()) pending.reject(error)
    session.pending.clear()
    if (this.session === session) {
      this.session = null
      this.initialized = false
      this.resolvedDevice = null
    }
  }

  getResolvedDevice(): TransformersDevice | null { return this.resolvedDevice }
  isCpuMode(): boolean { return isTransformersCpuDevice(this.resolvedDevice ?? undefined) }
  getEngineType(): import('./LLMEngine').EngineType { return 'transformers' }
  isInitialized(): boolean { return this.initialized }
  getLoadedModelId(): string | null { return this.initialized ? this.config?.id ?? null : null }
  getContextInfo(): EngineContextInfo {
    const requested = this.config?.context_window_size ?? DEFAULT_CONTEXT_WINDOW_SIZE
    return { requested, effective: requested, source: this.config?.context_window_size ? 'config' : 'adapter_default' }
  }

  /** Tokenizer state never crosses the worker boundary. */
  countTokens(_text: string): null { return null }

  async countTokensAsync(text: string): Promise<number> {
    if (!this.session || !this.initialized) throw new Error('Engine not initialized')
    const result = await this.request(this.session, { type: 'countTokens', id: ++this.nextId, text })
    if (result.kind !== 'tokens') throw new Error('Invalid Transformers token count response')
    return result.count
  }

  getModelFamily(): string {
    const id = (this.config?.id ?? '').toLowerCase()
    if (id.includes('llama-3') || id.includes('llama3')) return 'llama3'
    if (id.includes('hermes')) return 'hermes'
    return 'default'
  }
}
