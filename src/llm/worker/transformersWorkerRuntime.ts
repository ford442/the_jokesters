import { env, InterruptableStoppingCriteria, pipeline, TextStreamer } from '@huggingface/transformers'
import type { ChatMessage } from '../LLMEngine'
import { resolveTransformersDevice, resolveTransformersDtype } from '../engineSelection'
import type { TransformersWorkerRequest, TransformersWorkerResponse } from './transformersWorkerProtocol'

interface Generator {
  (messages: ChatMessage[], options: Record<string, unknown>): Promise<unknown>
  tokenizer: ConstructorParameters<typeof TextStreamer>[0]
  dispose(): Promise<void>
}

class MeasuredTextStreamer extends TextStreamer {
  promptTokens: number | null = null

  override put(value: bigint[][]): void {
    // The first put is the real tokenized prompt, before TextStreamer skips it.
    this.promptTokens ??= value[0]?.length ?? 0
    super.put(value)
  }
}

/** Owns all model state; only serializable messages leave this worker. */
export class TransformersWorkerRuntime {
  private generator: Generator | null = null
  private loading: Promise<void> | null = null
  private generation: { id: number; stopping: InterruptableStoppingCriteria; done: Promise<void> } | null = null
  private disposed = false

  constructor(private readonly send: (response: TransformersWorkerResponse) => void) {}

  async handle(request: TransformersWorkerRequest): Promise<void> {
    try {
      if (this.disposed && request.type !== 'dispose') throw new Error('Transformers worker disposed')
      switch (request.type) {
        case 'initialize': {
          if (this.loading || this.generator) throw new Error('Transformers worker already initialized')
          this.loading = this.initialize(request)
          await this.loading
          break
        }
        case 'generate': {
          if (!this.generator) throw new Error('Engine not initialized')
          if (this.generation) throw new Error('Generation already in progress')
          const stopping = new InterruptableStoppingCriteria()
          // Defer invocation until generation is installed, even for synchronous test doubles.
          const done = Promise.resolve().then(async () => {
            const generator = this.generator!
            let completionTokens = 0
            let firstTokenAt: number | undefined
            let lastTokenAt = 0
            let firstBatchTokens = 0
            const streamer = new MeasuredTextStreamer(generator.tokenizer, {
              skip_prompt: true,
              callback_function: (text: string) => this.send({ type: 'chunk', id: request.id, text }),
              token_callback_function: (tokens: bigint[]) => {
                if (!tokens.length) return
                const now = performance.now()
                if (firstTokenAt === undefined) {
                  firstTokenAt = now
                  firstBatchTokens = tokens.length
                }
                lastTokenAt = now
                completionTokens += tokens.length
              },
            })
            const startedAt = performance.now()
            await generator(request.messages, {
              max_new_tokens: request.options.max_tokens ?? 256,
              temperature: request.options.temperature ?? 0.7,
              top_p: request.options.top_p ?? 0.9,
              repetition_penalty: request.options.repetition_penalty ?? 1,
              do_sample: true,
              return_full_text: false,
              streamer,
              stopping_criteria: stopping,
            })
            if (streamer.promptTokens !== null) {
              const ttftMs = firstTokenAt === undefined ? undefined : firstTokenAt - startedAt
              const decodeMs = firstTokenAt === undefined ? 0 : lastTokenAt - firstTokenAt
              this.send({
                type: 'usage', id: request.id,
                usage: {
                  prefillTokens: streamer.promptTokens,
                  completionTokens,
                  ttftMs,
                  prefillTokPerSec: ttftMs && ttftMs > 0 ? streamer.promptTokens * 1000 / ttftMs : undefined,
                  decodeTokPerSec: decodeMs > 0 ? (completionTokens - firstBatchTokens) * 1000 / decodeMs : undefined,
                },
              })
            }
          })
          this.generation = { id: request.id, stopping, done }
          try {
            await done
          } finally {
            this.generation = null
          }
          this.send({ type: 'result', id: request.id, result: { kind: 'done' } })
          break
        }
        case 'interrupt':
          if (this.generation?.id === request.generationId) this.generation.stopping.interrupt()
          this.send({ type: 'result', id: request.id, result: { kind: 'done' } })
          break
        case 'countTokens': {
          if (!this.generator) throw new Error('Engine not initialized')
          const count = this.generator.tokenizer.encode(request.text, { add_special_tokens: false }).length
          this.send({ type: 'result', id: request.id, result: { kind: 'tokens', count } })
          break
        }
        case 'dispose': {
          this.disposed = true
          this.generation?.stopping.interrupt()
          await this.loading?.catch(() => {})
          await this.generation?.done.catch(() => {})
          const generator = this.generator
          this.generator = null
          await generator?.dispose()
          this.send({ type: 'result', id: request.id, result: { kind: 'done' } })
          break
        }
      }
    } catch (reason) {
      const error = reason instanceof Error ? reason : new Error(String(reason))
      this.send({ type: 'error', id: request.id, error: { name: error.name, message: error.message, stack: error.stack } })
    }
  }

  private async initialize(request: Extract<TransformersWorkerRequest, { type: 'initialize' }>): Promise<void> {
    const report = (progress: number, text: string) => {
      this.send({ type: 'progress', id: request.id, report: { progress, text, timeElapsed: 0 } })
    }
    const config = request.config
    env.backends.onnx.wasm!.proxy = false
    env.allowLocalModels = false
    const remoteEnv = env as typeof env & { remotePathTemplate: string }
    const useHub = () => {
      env.remoteHost = 'https://huggingface.co'
      remoteEnv.remotePathTemplate = '{model}/resolve/{revision}/'
    }
    if (config.skipMirror) useHub()
    else {
      env.remoteHost = request.mirrorOrigin
      remoteEnv.remotePathTemplate = 'models/transformers/{model}/resolve/{revision}/'
    }
    report(0, `Loading ${request.name}...`)
    const requested = request.deviceOverride ?? config.device ?? 'webgpu'
    let adapterAvailable = false
    if (requested === 'webgpu') {
      try {
        adapterAvailable = (await navigator.gpu?.requestAdapter()) != null
      } catch {
        // A failed probe is an explicit WASM fallback, just like a null adapter.
      }
    }
    const device = resolveTransformersDevice(config.device, request.deviceOverride, adapterAvailable)
    const dtype = resolveTransformersDtype(config.dtype, device)
    if (requested === 'webgpu' && device !== 'webgpu') {
      report(0, `No WebGPU adapter — Transformers.js using WASM (${dtype}), slower`)
    }
    const load = async () => await pipeline('text-generation', config.model_id, {
      device,
      dtype,
      progress_callback: (progress) => {
        if (progress.status === 'progress') report(progress.progress / 100, `Downloading ${progress.file}...`)
      },
    }) as unknown as Generator
    try {
      this.generator = await load()
    } catch (mirrorError) {
      if (config.skipMirror) throw mirrorError
      report(0, 'Mirror load failed — retrying from Hugging Face Hub...')
      useHub()
      this.generator = await load()
    }
    report(1, 'Model loaded')
    this.send({ type: 'result', id: request.id, result: { kind: 'initialized', device } })
  }
}
