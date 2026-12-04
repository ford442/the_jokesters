import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { TransformersEngineAdapter } from '../../src/llm/TransformersEngineAdapter'
import { downloadBlurb, getBlessedPreset } from '../../src/app/modelGuide'
import type { UnifiedModelConfig } from '../../src/llm/LLMEngine'
import type { TransformersWorkerRequest, TransformersWorkerResponse } from '../../src/llm/worker/transformersWorkerProtocol'

const config: UnifiedModelConfig = {
  id: 'qwen', name: 'Qwen', vram_required_MB: 1500, context_window_size: 2048,
  transformers: { model_id: 'test/qwen', device: 'webgpu', dtype: 'q4f16' },
}

class FakeWorker {
  onmessage: ((event: MessageEvent<TransformersWorkerResponse>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  onmessageerror: (() => void) | null = null
  requests: TransformersWorkerRequest[] = []
  terminate = vi.fn()
  postMessage = vi.fn((request: TransformersWorkerRequest) => { this.requests.push(request) })
  reply(response: TransformersWorkerResponse) { this.onmessage?.({ data: response } as MessageEvent<TransformersWorkerResponse>) }
  last() { return this.requests[this.requests.length - 1]! }
  complete(id = this.last().id) { this.reply({ type: 'result', id, result: { kind: 'done' } }) }
}

async function flush() { for (let i = 0; i < 6; i++) await Promise.resolve() }

async function setup() {
  const worker = new FakeWorker()
  const createWorker = vi.fn(() => worker as unknown as Worker)
  const engine = new TransformersEngineAdapter({ createWorker })
  const onProgress = vi.fn()
  const init = engine.initialize(config, onProgress)
  await flush()
  worker.reply({ type: 'progress', id: worker.last().id, report: { progress: 0.5, text: 'Downloading...', timeElapsed: 0 } })
  worker.reply({ type: 'result', id: worker.last().id, result: { kind: 'initialized', device: 'wasm' } })
  await init
  return { engine, worker, createWorker, onProgress }
}

afterEach(() => { vi.useRealTimers() })

describe('Transformers worker adapter', () => {
  it('does not present a GPU VRAM estimate as the CPU launch RAM requirement', () => {
    const qwen = downloadBlurb(getBlessedPreset('Qwen2.5-0.5B-Instruct-ONNX')!)
    expect(qwen).toContain('Previous release testing observed ~4–5 GB renderer RAM with voice')
    expect(qwen).toContain('needs remeasurement')
    expect(qwen).not.toContain('GB VRAM at runtime')
    const cpu = downloadBlurb(getBlessedPreset('vicuna-7b-v1.5-GGUF')!)
    expect(cpu).toContain('system RAM, not VRAM')
    expect(cpu).not.toContain('GB VRAM at runtime')
  })

  it('keeps HF inference imports out of the main thread and uses a Vite-detectable worker URL', () => {
    const source = readFileSync(new URL('../../src/llm/TransformersEngineAdapter.ts', import.meta.url), 'utf8')
    expect(source).not.toContain("from '@huggingface/transformers'")
    expect(source).toMatch(/new Worker\(new URL\('\.\/worker\/transformers\.worker\.ts', import\.meta\.url\)/)
  })

  it('forwards progress and reports the resolved CPU device and model context', async () => {
    const { engine, onProgress } = await setup()
    expect(onProgress).toHaveBeenCalledWith({ progress: 0.5, text: 'Downloading...', timeElapsed: 0 })
    expect(engine.getResolvedDevice()).toBe('wasm')
    expect(engine.isCpuMode()).toBe(true)
    expect(engine.isInitialized()).toBe(true)
    expect(engine.getLoadedModelId()).toBe('qwen')
    expect(engine.getContextInfo()).toEqual({ requested: 2048, effective: 2048, source: 'config' })
    expect(engine.countTokens('hello')).toBeNull()
  })

  it('streams chunks in order, flushes the final chunk and excludes callback functions from RPC', async () => {
    const { engine, worker } = await setup()
    const onUsage = vi.fn()
    const stream = engine.chat([{ role: 'user', content: 'hello' }], { max_tokens: 9, onUsage })
    const first = stream.next()
    const request = worker.last()
    expect(request.type).toBe('generate')
    expect(structuredClone(request)).toEqual(request)
    worker.reply({ type: 'chunk', id: request.id, text: 'one' })
    worker.reply({ type: 'chunk', id: request.id, text: 'two' })
    worker.reply({ type: 'usage', id: request.id, usage: { prefillTokens: 3, completionTokens: 9, decodeTokPerSec: 5 } })
    worker.complete(request.id)
    expect(await first).toEqual({ done: false, value: 'one' })
    expect(await stream.next()).toEqual({ done: false, value: 'two' })
    expect((await stream.next()).done).toBe(true)
    expect(onUsage).toHaveBeenCalledExactlyOnceWith({ prefillTokens: 3, completionTokens: 9, decodeTokPerSec: 5 })
  })

  it('counts tokens asynchronously via request IDs', async () => {
    const { engine, worker } = await setup()
    const count = engine.countTokensAsync('hello')
    worker.reply({ type: 'result', id: worker.last().id, result: { kind: 'tokens', count: 3 } })
    expect(await count).toBe(3)
  })

  it('rejects overlapping generations and propagates remote failures after buffered chunks', async () => {
    const { engine, worker } = await setup()
    const stream = engine.chat([], {})
    const first = stream.next()
    const id = worker.last().id
    await expect(engine.chat([], {}).next()).rejects.toThrow('already in progress')
    worker.reply({ type: 'chunk', id, text: 'partial' })
    worker.reply({ type: 'error', id, error: { name: 'RangeError', message: 'out of memory' } })
    expect((await first).value).toBe('partial')
    await expect(stream.next()).rejects.toMatchObject({ name: 'RangeError', message: 'out of memory' })
  })

  it.each(['error', 'messageerror'] as const)('rejects pending calls and releases a crashed worker (%s)', async (event) => {
    const { engine, worker } = await setup()
    const count = engine.countTokensAsync('hello')
    const rejected = expect(count).rejects.toThrow(/Transformers worker/)
    if (event === 'error') worker.onerror?.({ message: 'crash' } as ErrorEvent)
    else worker.onmessageerror?.()
    await rejected
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(engine.isInitialized()).toBe(false)
  })

  it('cleans up failed model loads and preserves error details', async () => {
    const worker = new FakeWorker()
    const engine = new TransformersEngineAdapter({ createWorker: () => worker as unknown as Worker })
    const init = engine.initialize(config)
    const rejected = expect(init).rejects.toMatchObject({ name: 'TypeError', message: 'download failed' })
    await flush()
    worker.reply({ type: 'error', id: worker.last().id, error: { name: 'TypeError', message: 'download failed' } })
    await rejected
    expect(engine.isInitialized()).toBe(false)
    expect(worker.terminate).toHaveBeenCalledOnce()
  })

  it('interrupts cooperatively without discarding the loaded pipeline', async () => {
    const { engine, worker } = await setup()
    const stream = engine.chat([], {})
    const next = stream.next()
    const generationId = worker.last().id
    const interrupted = engine.interrupt()
    expect(worker.last()).toMatchObject({ type: 'interrupt', generationId })
    worker.complete()
    worker.complete(generationId)
    await interrupted
    expect((await next).done).toBe(true)
    expect(engine.isInitialized()).toBe(true)
    expect(worker.terminate).not.toHaveBeenCalled()
  })

  it('interrupts when a consumer closes the streaming iterator early', async () => {
    const { engine, worker } = await setup()
    const stream = engine.chat([], {})
    const first = stream.next()
    const generationId = worker.last().id
    worker.reply({ type: 'chunk', id: generationId, text: 'partial' })
    await first
    const closed = stream.return(undefined)
    await flush()
    expect(worker.last()).toMatchObject({ type: 'interrupt', generationId })
    worker.complete()
    worker.complete(generationId)
    expect((await closed).done).toBe(true)
    expect(engine.isInitialized()).toBe(true)
  })

  it('settles an active stream when the engine is terminated', async () => {
    const { engine, worker } = await setup()
    const stream = engine.chat([], {})
    const pendingChunk = stream.next()
    const terminated = engine.terminate()
    expect(worker.last().type).toBe('dispose')
    worker.complete()
    await terminated
    expect((await pendingChunk).done).toBe(true)
    expect(worker.terminate).toHaveBeenCalledOnce()
  })

  it('rejects and releases the worker when postMessage cannot clone a request', async () => {
    const worker = new FakeWorker()
    worker.postMessage.mockImplementation(() => { throw new Error('could not clone') })
    const engine = new TransformersEngineAdapter({ createWorker: () => worker as unknown as Worker })
    await expect(engine.initialize(config)).rejects.toThrow('could not clone')
    expect(worker.terminate).toHaveBeenCalledOnce()
  })

  it('hard-stops an unresponsive CPU generation and reloads in a new worker on the next turn', async () => {
    vi.useFakeTimers()
    const { engine, worker, createWorker } = await setup()
    const stream = engine.chat([], {})
    const next = stream.next()
    const interrupted = engine.interrupt()
    await vi.advanceTimersByTimeAsync(500)
    await interrupted
    expect((await next).done).toBe(true)
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(engine.isInitialized()).toBe(false)
    const fresh = new FakeWorker()
    createWorker.mockReturnValueOnce(fresh as unknown as Worker)
    const newStream = engine.chat([], {})
    const newNext = newStream.next()
    await flush()
    fresh.reply({ type: 'result', id: fresh.last().id, result: { kind: 'initialized', device: 'wasm' } })
    await flush()
    expect(fresh.last().type).toBe('generate')
    fresh.complete()
    expect((await newNext).done).toBe(true)
  })

  it.each([false, true])('cancels cached-model reload before generation (worker spawned: %s)', async (spawned) => {
    vi.useFakeTimers()
    const { engine, worker, createWorker } = await setup()
    const first = engine.chat([], {})
    const firstNext = first.next()
    const interrupted = engine.interrupt()
    await vi.advanceTimersByTimeAsync(500)
    await interrupted
    await firstNext
    expect(worker.terminate).toHaveBeenCalledOnce()

    const fresh = new FakeWorker()
    createWorker.mockReturnValueOnce(fresh as unknown as Worker)
    const stream = engine.chat([], {})
    const next = stream.next()
    if (spawned) await flush()
    await engine.interrupt()
    await flush()
    expect((await next).done).toBe(true)
    expect(fresh.requests.some(request => request.type === 'generate')).toBe(false)
    expect(engine.isInitialized()).toBe(false)
  })

  it('disposes the pipeline before terminating an idle worker and is idempotent', async () => {
    const { engine, worker } = await setup()
    const terminated = engine.terminate()
    expect(worker.last().type).toBe('dispose')
    expect(worker.terminate).not.toHaveBeenCalled()
    worker.complete()
    await terminated
    await engine.terminate()
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(engine.getLoadedModelId()).toBeNull()
  })

  it('bounds unresponsive disposal and never leaves pending generation or token calls hanging', async () => {
    vi.useFakeTimers()
    const { engine, worker } = await setup()
    const count = engine.countTokensAsync('hello')
    const rejected = expect(count).rejects.toThrow('terminated')
    const terminated = engine.terminate()
    await vi.advanceTimersByTimeAsync(1000)
    await terminated
    await rejected
    expect(worker.terminate).toHaveBeenCalledOnce()
  })

  it('cancels model loading immediately and ignores late replies from the old worker', async () => {
    const worker = new FakeWorker()
    const engine = new TransformersEngineAdapter({ createWorker: () => worker as unknown as Worker })
    const init = engine.initialize(config)
    const rejected = expect(init).rejects.toThrow('terminated')
    await flush()
    const lateMessage = worker.onmessage
    await engine.terminate()
    lateMessage?.({ data: { type: 'result', id: worker.last().id, result: { kind: 'initialized', device: 'wasm' } } } as MessageEvent<TransformersWorkerResponse>)
    await rejected
    expect(engine.isInitialized()).toBe(false)
  })

  it('fences overlapping initialize calls before a worker is created', async () => {
    const worker = new FakeWorker()
    const createWorker = vi.fn(() => worker as unknown as Worker)
    const engine = new TransformersEngineAdapter({ createWorker })
    const first = engine.initialize(config)
    const rejected = expect(first).rejects.toThrow('cancelled')
    const second = engine.initialize(config)
    await flush()
    worker.reply({ type: 'result', id: worker.last().id, result: { kind: 'initialized', device: 'wasm' } })
    await second
    await rejected
    expect(createWorker).toHaveBeenCalledOnce()
  })
})
