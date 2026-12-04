import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { clearModelWeightCaches } from '../../src/app/modelCache'
import { isOwnedModelUrl } from '../../src/app/modelCacheOwnership'
import { VPS_STORAGE_URL } from '../../src/utils/vpsStorageUrl'

const owned = `${VPS_STORAGE_URL}/Hermes-3-Llama-3.2-3B-q4f32_1-MLC/resolve/main/params_shard_0.bin`
const foreign = 'https://huggingface.co/another-app/model/resolve/main/params_shard_0.bin'

function fakeIndexedDB(databases: Record<string, Set<string>>, keyPath = 'url') {
  const opened: string[] = []
  const deleted = vi.fn()
  const factory = {
    databases: async () => Object.keys(databases).map((name) => ({ name })),
    deleteDatabase: deleted,
    open(name: string) {
      opened.push(name)
      const request = {} as IDBOpenDBRequest
      const keys = databases[name]
      const db = {
        close: vi.fn(),
        objectStoreNames: { contains: (store: string) => store === 'urls' },
        transaction() {
          const transaction = {} as IDBTransaction
          let cursorRequested = false
          queueMicrotask(() => {
            if (!cursorRequested) transaction.oncomplete?.({} as Event)
          })
          const store = {
            keyPath,
            delete: (key: string) => keys.delete(key),
            openKeyCursor() {
              cursorRequested = true
              const values = [...keys]
              let index = 0
              const cursorRequest = {} as IDBRequest<IDBCursor | null>
              const advance = () => queueMicrotask(() => {
                const key = values[index++]
                Object.assign(cursorRequest, {
                  result: key === undefined ? null : { primaryKey: key, continue: advance },
                })
                cursorRequest.onsuccess?.({} as Event)
                if (key === undefined) transaction.oncomplete?.({} as Event)
              })
              advance()
              return cursorRequest
            },
          }
          Object.assign(transaction, { objectStore: () => store })
          return transaction
        },
      }
      queueMicrotask(() => {
        Object.assign(request, { result: db })
        request.onsuccess?.({} as Event)
      })
      return request
    },
  }
  return { factory, opened, deleted }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('app-owned model cache cleanup', () => {
  it('only removes owned URLs in actual globally named library Cache Storage caches', async () => {
    const records = new Map([
      ['foreign-site-cache', new Set([owned, foreign])],
      ['workbox-precache-other-app', new Set(['https://shared.test/another-app/index.html'])],
      ['webllm/model', new Set([owned, foreign])],
      ['webllm/config', new Set([owned, foreign])],
      ['webllm/wasm', new Set([`${VPS_STORAGE_URL}/wasm-libs/Llama-2-7b-chat-hf-q4f32_1-ctx4k_cs1k-webgpu.wasm`, foreign])],
      ['transformers-cache', new Set(['https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct/resolve/main/config.json', foreign])],
    ])
    const deleteCache = vi.fn()
    vi.stubGlobal('caches', {
      keys: async () => [...records.keys()],
      delete: deleteCache,
      open: async (name: string) => ({
        keys: async () => [...records.get(name)!].map((url) => new Request(url)),
        delete: async (request: Request) => records.get(name)!.delete(request.url),
      }),
    })
    const postMessage = vi.fn()
    vi.stubEnv('BASE_URL', '/the-jokesters/')
    vi.stubGlobal('location', { origin: 'https://shared.test' })
    vi.stubGlobal('navigator', {
      serviceWorker: {
        controller: { scriptURL: 'https://shared.test/the-jokesters/service-worker.js', postMessage },
      },
    })
    await clearModelWeightCaches()
    expect(records.get('foreign-site-cache')).toEqual(new Set([owned, foreign]))
    expect(records.get('workbox-precache-other-app')?.size).toBe(1)
    for (const name of ['webllm/model', 'webllm/config', 'webllm/wasm', 'transformers-cache']) {
      expect(records.get(name)).toEqual(new Set([foreign]))
    }
    expect(deleteCache).not.toHaveBeenCalled()
    expect(postMessage).toHaveBeenCalledWith({ type: 'CLEAR_CACHE' })
  })

  it('does not send cache-clear commands to a foreign controlling worker', async () => {
    const postMessage = vi.fn()
    vi.stubEnv('BASE_URL', '/the-jokesters/')
    vi.stubGlobal('location', { origin: 'https://shared.test' })
    vi.stubGlobal('navigator', {
      serviceWorker: { controller: { scriptURL: 'https://shared.test/service-worker.js', postMessage } },
    })
    vi.stubGlobal('caches', undefined)
    await clearModelWeightCaches()
    expect(postMessage).not.toHaveBeenCalled()
  })

  it.each([
    { dev: true, script: '/the-jokesters/dev-sw.js?dev-sw', expected: true },
    { dev: false, script: '/the-jokesters/dev-sw.js?dev-sw', expected: false },
    { dev: true, script: '/another-app/dev-sw.js?dev-sw', expected: false },
    { dev: true, script: '/the-jokesters/dev-sw.js?foreign', expected: false },
    { dev: true, script: 'https://foreign.test/the-jokesters/dev-sw.js?dev-sw', expected: false },
  ])('restricts dev worker cleanup: $dev $script', async ({ dev, script, expected }) => {
    const postMessage = vi.fn()
    vi.stubEnv('DEV', dev)
    vi.stubEnv('BASE_URL', '/the-jokesters/')
    vi.stubGlobal('location', { origin: 'https://shared.test' })
    vi.stubGlobal('navigator', {
      serviceWorker: {
        controller: { scriptURL: new URL(script, 'https://shared.test').href, postMessage },
      },
    })
    vi.stubGlobal('caches', undefined)
    await clearModelWeightCaches()
    expect(postMessage).toHaveBeenCalledTimes(expected ? 1 : 0)
  })

  it('does not unregister sibling service workers from cache UI or registration setup', () => {
    for (const file of ['modelPicker.ts', 'serviceWorkerSetup.ts']) {
      const source = readFileSync(new URL(`../../src/app/${file}`, import.meta.url), 'utf8')
      expect(source).not.toContain('.unregister(')
      expect(source).not.toContain('.getRegistrations(')
    }
  })

  it('preserves unrelated IDBs and foreign rows in shared WebLLM IDBs', async () => {
    const databases = {
      'webllm/model': new Set([owned, foreign]),
      'other-app-cache': new Set([owned, foreign]),
      'webllm-foreign-cache': new Set([foreign]),
      jokestersDB: new Set(['episode-123']),
    }
    const { factory, opened, deleted } = fakeIndexedDB(databases)
    vi.stubGlobal('indexedDB', factory)
    vi.stubGlobal('caches', undefined)
    await clearModelWeightCaches()
    expect(databases['webllm/model']).toEqual(new Set([foreign]))
    expect(databases['other-app-cache']).toEqual(new Set([owned, foreign]))
    expect(databases.jokestersDB).toEqual(new Set(['episode-123']))
    expect(opened).toEqual(['webllm/model'])
    expect(deleted).not.toHaveBeenCalled()
  })

  it('does not open IDBs when enumeration is unsupported', async () => {
    const open = vi.fn()
    vi.stubGlobal('indexedDB', { open })
    vi.stubGlobal('caches', undefined)
    await clearModelWeightCaches()
    expect(open).not.toHaveBeenCalled()
  })

  it('leaves an unknown schema in a library-named database untouched', async () => {
    const records = new Set([owned, foreign])
    const { factory, deleted } = fakeIndexedDB({ 'webllm/model': records }, 'different-key')
    vi.stubGlobal('indexedDB', factory)
    vi.stubGlobal('caches', undefined)
    await clearModelWeightCaches()
    expect(records).toEqual(new Set([owned, foreign]))
    expect(deleted).not.toHaveBeenCalled()
  })

  it('uses exact registry roots/files, not host or substring matching', () => {
    expect(isOwnedModelUrl(owned)).toBe(true)
    expect(isOwnedModelUrl(owned.replace('storage.1ink.us', 'storage.noahcohn.com'))).toBe(true)
    expect(isOwnedModelUrl(`${owned}?download=true`)).toBe(true)
    for (const url of [
      foreign, 'https://foreign.test/?url=' + owned,
      `${VPS_STORAGE_URL}/another-app/weights.bin`,
      `${VPS_STORAGE_URL}/Hermes-3-Llama-3.2-3B-q4f32_1-MLC-foreign/weights.bin`,
      `${VPS_STORAGE_URL}/Hermes-3-Llama-3.2-3B-q4f32_1-MLC/../foreign/weights.bin`,
      'not a URL',
    ]) expect(isOwnedModelUrl(url)).toBe(false)
  })
})
