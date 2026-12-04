import { isOwnedModelUrl } from './modelCacheOwnership'

// Inspected in @mlc-ai/web-llm 0.2.84 (ArtifactCache / ArtifactIndexedDBCache)
// and @huggingface/transformers 4.2 (env.cacheKey).
const WEBLLM_CACHE_NAMES = new Set(['webllm/model', 'webllm/config', 'webllm/wasm'])
const MODEL_CACHE_NAMES = new Set([...WEBLLM_CACHE_NAMES, 'transformers-cache'])

async function clearLibraryModelDatabase(name: string, factory: IDBFactory): Promise<void> {
  if (!WEBLLM_CACHE_NAMES.has(name)) return
  await new Promise<void>((resolve, reject) => {
    const request = factory.open(name)
    let cancelled = false
    request.onupgradeneeded = () => {
      // The enumerated database disappeared; do not create a replacement.
      request.transaction?.abort()
    }
    request.onerror = () => reject(request.error)
    request.onblocked = () => {
      cancelled = true
      reject(new Error(`Model cache database blocked: ${name}`))
    }
    request.onsuccess = () => {
      const db = request.result
      if (cancelled || !db.objectStoreNames.contains('urls')) {
        db.close()
        resolve()
        return
      }
      const transaction = db.transaction('urls', 'readwrite')
      transaction.oncomplete = () => { db.close(); resolve() }
      transaction.onerror = transaction.onabort = () => { db.close(); reject(transaction.error) }
      const store = transaction.objectStore('urls')
      // Leave unexpected library versions / schemas untouched.
      if (store.keyPath !== 'url') return
      const cursor = store.openKeyCursor()
      cursor.onsuccess = () => {
        const entry = cursor.result
        if (!entry) return
        if (isOwnedModelUrl(entry.primaryKey)) store.delete(entry.primaryKey)
        entry.continue()
      }
    }
  })
}

/**
 * Clear cached WebLLM / model weights without unregistering the service worker.
 * The SW must stay in control so the next retry still gets Range striping.
 */
export async function clearModelWeightCaches(): Promise<void> {
  const indexedDb = (
    globalThis as typeof globalThis & {
      indexedDB?: IDBFactory & { databases?: () => Promise<Array<{ name?: string }>> }
    }
  ).indexedDB

  try {
    const dbs = (await indexedDb?.databases?.()) ?? []
    for (const db of dbs) {
      // Library databases are origin-wide too. Never infer ownership from "cache" or
      // "webllm" in a name; unknown schemas must remain untouched.
      if (db.name && indexedDb) {
        try {
          await clearLibraryModelDatabase(db.name, indexedDb)
        } catch (error) {
          console.warn('[Storage] Model database cleanup failed:', db.name, error)
        }
      }
    }
  } catch (error) {
    console.warn('[Storage] IndexedDB enumeration failed:', error)
  }

  try {
    if (typeof caches !== 'undefined') {
      const cacheNames = await caches.keys()
      for (const name of cacheNames) {
        if (!MODEL_CACHE_NAMES.has(name)) continue
        try {
          const cache = await caches.open(name)
          for (const request of await cache.keys()) {
            if (isOwnedModelUrl(request.url)) await cache.delete(request)
          }
        } catch (error) {
          console.warn('[Storage] Model cache cleanup failed:', name, error)
        }
      }
    }
  } catch (error) {
    console.warn('[Storage] Model Cache Storage cleanup failed:', error)
  }

  try {
    const controller = navigator.serviceWorker?.controller
    const ownWorkerUrl = new URL(`${import.meta.env.BASE_URL}service-worker.js`, location.origin).href
    const ownDevWorkerUrl = new URL(`${import.meta.env.BASE_URL}dev-sw.js?dev-sw`, location.origin).href
    if (controller && (
      controller.scriptURL === ownWorkerUrl ||
      (import.meta.env.DEV && controller.scriptURL === ownDevWorkerUrl)
    )) {
      controller.postMessage({ type: 'CLEAR_CACHE' })
    }
  } catch {
    /* SW not controlling this page */
  }
}
