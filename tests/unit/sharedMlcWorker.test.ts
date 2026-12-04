import { describe, expect, it, vi } from 'vitest'
import path from 'node:path'
import viteConfig, { sharedMlcWorker } from '../../vite.config'

describe('shared MLC worker packaging', () => {
  const client = path.resolve(__dirname, '../../src/llm/worker/mlcWorkerEngine.ts')
  const source = `new Worker(new URL('./mlc.worker.ts', import.meta.url), { type: 'module', name: 'jokesters-mlc' })`

  function transform(code: string, id: string) {
    const plugin = sharedMlcWorker()
    const emitFile = vi.fn(() => 'worker_reference')
    const error = (message: string): never => { throw new Error(message) }
    const hook = plugin.transform
    if (typeof hook !== 'function') throw new Error('Expected transform function')
    // Only the two Rollup context methods used by this build-only transform.
    const result = hook.call({ emitFile, error } as never, code, id)
    return { result, emitFile, plugin }
  }

  it('emits a real module entry in the app graph without a blob or inline worker', () => {
    const { result, emitFile, plugin } = transform(source, client)
    expect(plugin.apply).toBe('build')
    expect(plugin.enforce).toBe('pre')
    expect(emitFile).toHaveBeenCalledWith({
      type: 'chunk',
      id: path.resolve(__dirname, '../../src/llm/worker/mlc.worker.ts'),
      name: 'mlc.worker',
    })
    expect(result).toEqual({
      code: `new Worker(import.meta.ROLLUP_FILE_URL_worker_reference, { type: 'module', name: 'jokesters-mlc' })`,
      map: null,
    })
  })

  it('does not rewrite unrelated workers', () => {
    const { result, emitFile } = transform(source, '/other/worker.ts')
    expect(result).toBeUndefined()
    expect(emitFile).not.toHaveBeenCalled()
  })

  it('fails closed if the source constructor changes', () => {
    expect(() => transform('new Worker(otherUrl)', client)).toThrow('MLC worker constructor changed')
  })

  it('only adds the same-graph benchmark entry for explicitly opted-in builds', async () => {
    if (typeof viteConfig !== 'function') throw new Error('Expected config function')
    try {
      vi.stubEnv('PERF_BENCHMARK', '')
      const normal = await viteConfig({ command: 'build', mode: 'production' })
      expect(normal.build?.rollupOptions?.input).toBe(path.resolve(__dirname, '../../index.html'))
      vi.stubEnv('PERF_BENCHMARK', '1')
      const benchmark = await viteConfig({ command: 'build', mode: 'production' })
      expect(benchmark.build?.rollupOptions?.input).toEqual({
        index: path.resolve(__dirname, '../../index.html'),
        benchmark: path.resolve(__dirname, '../perf/browser-runner.html'),
      })
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
