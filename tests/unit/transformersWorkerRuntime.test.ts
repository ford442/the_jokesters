import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TransformersWorkerRequest, TransformersWorkerResponse } from '../../src/llm/worker/transformersWorkerProtocol'

const mocks = vi.hoisted(() => ({
  pipeline: vi.fn(),
  env: { backends: { onnx: { wasm: { proxy: true } } }, allowLocalModels: true, remoteHost: '', remotePathTemplate: '' },
  interrupted: vi.fn(),
}))
vi.mock('@huggingface/transformers', () => ({
  pipeline: mocks.pipeline,
  env: mocks.env,
  InterruptableStoppingCriteria: class { interrupt = mocks.interrupted },
  TextStreamer: class {
    callback_function: (text: string) => void
    token_callback_function?: (tokens: bigint[]) => void
    next_tokens_are_prompt = true
    constructor(_tokenizer: unknown, options: { callback_function: (text: string) => void; token_callback_function?: (tokens: bigint[]) => void }) {
      this.callback_function = options.callback_function
      this.token_callback_function = options.token_callback_function
    }
    put(value: bigint[][]) {
      if (this.next_tokens_are_prompt) { this.next_tokens_are_prompt = false; return }
      this.token_callback_function?.(value[0])
    }
  },
}))

import { TransformersWorkerRuntime } from '../../src/llm/worker/transformersWorkerRuntime'

const init: Extract<TransformersWorkerRequest, { type: 'initialize' }> = {
  type: 'initialize', id: 1, name: 'Qwen', mirrorOrigin: 'https://storage.example',
  config: { model_id: 'test/qwen', device: 'webgpu', dtype: 'q4f16' },
}

function generator() {
  return Object.assign(vi.fn(async () => {}), {
    tokenizer: { encode: vi.fn(() => [1, 2, 3]) },
    dispose: vi.fn(async () => {}),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.pipeline.mockReset()
  vi.stubGlobal('navigator', { gpu: { requestAdapter: vi.fn(async () => null) } })
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('Transformers worker runtime', () => {
  it('loads CPU-friendly q4 in the worker, normalizes progress and announces WASM explicitly', async () => {
    mocks.pipeline.mockImplementation(async (_task, _model, options) => {
      options.progress_callback({ status: 'progress', progress: 50, file: 'model.onnx' })
      return generator()
    })
    const send = vi.fn()
    await new TransformersWorkerRuntime(send).handle(init)
    expect(mocks.pipeline).toHaveBeenCalledWith('text-generation', 'test/qwen', expect.objectContaining({ device: 'wasm', dtype: 'q4' }))
    expect(send).toHaveBeenCalledWith({ type: 'progress', id: 1, report: { progress: 0.5, text: 'Downloading model.onnx...', timeElapsed: 0 } })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'progress', report: expect.objectContaining({ text: expect.stringContaining('using WASM') }) }))
    expect(send).toHaveBeenLastCalledWith({ type: 'result', id: 1, result: { kind: 'initialized', device: 'wasm' } })
    expect(mocks.env.backends.onnx.wasm.proxy).toBe(false)
  })

  it('honors CPU override without probing a GPU', async () => {
    mocks.pipeline.mockResolvedValue(generator())
    const runtime = new TransformersWorkerRuntime(vi.fn())
    await runtime.handle({ ...init, deviceOverride: 'wasm' })
    expect(navigator.gpu.requestAdapter).not.toHaveBeenCalled()
    expect(mocks.pipeline).toHaveBeenCalledWith('text-generation', 'test/qwen', expect.objectContaining({ device: 'wasm', dtype: 'q4' }))
  })

  it('keeps a working WebGPU device and dtype', async () => {
    vi.stubGlobal('navigator', { gpu: { requestAdapter: vi.fn(async () => ({})) } })
    mocks.pipeline.mockResolvedValue(generator())
    await new TransformersWorkerRuntime(vi.fn()).handle(init)
    expect(mocks.pipeline).toHaveBeenCalledWith('text-generation', 'test/qwen', expect.objectContaining({ device: 'webgpu', dtype: 'q4f16' }))
  })

  it('retries mirror failures once on the Hub and respects skipMirror', async () => {
    const send = vi.fn()
    mocks.pipeline.mockRejectedValueOnce(new Error('404')).mockResolvedValueOnce(generator())
    await new TransformersWorkerRuntime(send).handle(init)
    expect(mocks.pipeline).toHaveBeenCalledTimes(2)
    expect(mocks.env.remoteHost).toBe('https://huggingface.co')
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'progress', report: expect.objectContaining({ text: expect.stringContaining('retrying') }) }))
    mocks.pipeline.mockReset().mockRejectedValue(new Error('network failed'))
    await new TransformersWorkerRuntime(send).handle({ ...init, id: 2, config: { ...init.config, skipMirror: true } })
    expect(mocks.pipeline).toHaveBeenCalledOnce()
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error', id: 2, error: expect.objectContaining({ message: 'network failed' }) }))
  })

  it('streams through TextStreamer, counts tokens and disposes ONNX sessions', async () => {
    const model = generator()
    model.mockImplementation(async (...args: unknown[]) => {
      const options = args[1] as { streamer: { callback_function: (text: string) => void } }
      options.streamer.callback_function('one')
      options.streamer.callback_function('two')
    })
    mocks.pipeline.mockResolvedValue(model)
    const responses: TransformersWorkerResponse[] = []
    const runtime = new TransformersWorkerRuntime(response => responses.push(response))
    await runtime.handle(init)
    await runtime.handle({ type: 'generate', id: 2, messages: [], options: { max_tokens: 7 } })
    expect(responses.filter(response => response.id === 2)).toEqual([
      { type: 'chunk', id: 2, text: 'one' },
      { type: 'chunk', id: 2, text: 'two' },
      { type: 'result', id: 2, result: { kind: 'done' } },
    ])
    await runtime.handle({ type: 'countTokens', id: 3, text: 'hello' })
    expect(responses.at(-1)).toEqual({ type: 'result', id: 3, result: { kind: 'tokens', count: 3 } })
    await runtime.handle({ type: 'dispose', id: 4 })
    await runtime.handle({ type: 'dispose', id: 5 })
    expect(model.dispose).toHaveBeenCalledOnce()
  })

  it('reports exact prompt/generated token counts and timing, not text chunk counts', async () => {
    const model = generator()
    model.mockImplementation(async (...args: unknown[]) => {
      const { streamer } = args[1] as { streamer: { put: (tokens: bigint[][]) => void } }
      streamer.put([[1n, 2n, 3n]])
      streamer.put([[4n]])
      streamer.put([[5n, 6n]])
    })
    mocks.pipeline.mockResolvedValue(model)
    const send = vi.fn()
    const runtime = new TransformersWorkerRuntime(send)
    await runtime.handle(init)
    vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(120).mockReturnValueOnce(160)
    await runtime.handle({ type: 'generate', id: 2, messages: [], options: {} })
    expect(send).toHaveBeenCalledWith({
      type: 'usage', id: 2,
      usage: { prefillTokens: 3, completionTokens: 3, ttftMs: 20, prefillTokPerSec: 150, decodeTokPerSec: 50 },
    })
    expect(model.tokenizer.encode).not.toHaveBeenCalled()
  })

  it('interrupts an active generation before graceful pipeline disposal', async () => {
    let finish!: () => void
    const model = generator()
    model.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    mocks.pipeline.mockResolvedValue(model)
    const send = vi.fn()
    const runtime = new TransformersWorkerRuntime(send)
    await runtime.handle(init)
    const generation = runtime.handle({ type: 'generate', id: 2, messages: [], options: {} })
    await Promise.resolve()
    await runtime.handle({ type: 'interrupt', id: 3, generationId: 99 })
    expect(mocks.interrupted).not.toHaveBeenCalled()
    const dispose = runtime.handle({ type: 'dispose', id: 4 })
    expect(mocks.interrupted).toHaveBeenCalledOnce()
    expect(model.dispose).not.toHaveBeenCalled()
    finish()
    await Promise.all([generation, dispose])
    expect(model.dispose).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith({ type: 'result', id: 4, result: { kind: 'done' } })
  })

  it('reports generation and disposal errors without unhandled rejections', async () => {
    const model = generator()
    model.mockRejectedValue(new Error('generation failed'))
    model.dispose.mockRejectedValue(new Error('dispose failed'))
    mocks.pipeline.mockResolvedValue(model)
    const send = vi.fn()
    const runtime = new TransformersWorkerRuntime(send)
    await runtime.handle(init)
    await runtime.handle({ type: 'generate', id: 2, messages: [], options: {} })
    await runtime.handle({ type: 'dispose', id: 3 })
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', id: 2, error: expect.objectContaining({ message: 'generation failed' }) }))
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error', id: 3, error: expect.objectContaining({ message: 'dispose failed' }) }))
  })
})
