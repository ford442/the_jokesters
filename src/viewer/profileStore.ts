/**
 * Local-only persistence for the Uno Secundo profile. Nothing here leaves the browser:
 * the profile is never part of cloud memory sync, episode export, or cast cards.
 *
 * Object stores (DB `jokesters-uno-secundo`):
 *   profile — the single JSON profile under key "me"
 *   blobs   — raw media (mic sample) keyed by string
 *   tensors — ArrayBuffers for UnoSecundoProfile.neural.tensors[].key (embeddings)
 */
import { parseProfile, type UnoSecundoProfile } from './unoSecundoProfile'

export interface ProfileStore {
  load(): Promise<UnoSecundoProfile | null>
  save(p: UnoSecundoProfile): Promise<void>
  putBlob(key: string, blob: Blob): Promise<void>
  getBlob(key: string): Promise<Blob | null>
  deleteBlob(key: string): Promise<void>
  putTensor(key: string, data: ArrayBuffer): Promise<void>
  getTensor(key: string): Promise<ArrayBuffer | null>
  /** "Forget me": deletes profile, media and tensors. */
  clear(): Promise<void>
}

export class MemoryProfileStore implements ProfileStore {
  private profile: UnoSecundoProfile | null = null
  private blobs = new Map<string, Blob>()
  private tensors = new Map<string, ArrayBuffer>()
  async load() { return this.profile }
  async save(p: UnoSecundoProfile) { this.profile = p }
  async putBlob(k: string, b: Blob) { this.blobs.set(k, b) }
  async getBlob(k: string) { return this.blobs.get(k) ?? null }
  async deleteBlob(k: string) { this.blobs.delete(k) }
  async putTensor(k: string, d: ArrayBuffer) { this.tensors.set(k, d) }
  async getTensor(k: string) { return this.tensors.get(k) ?? null }
  async clear() { this.profile = null; this.blobs.clear(); this.tensors.clear() }
}

const DB_NAME = 'jokesters-uno-secundo'
const STORES = ['profile', 'blobs', 'tensors'] as const
type StoreName = (typeof STORES)[number]

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function tx<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const req = fn(db.transaction(store, mode).objectStore(store))
        req.onsuccess = () => { resolve(req.result); db.close() }
        req.onerror = () => { reject(req.error); db.close() }
      }),
  )
}

export class IdbProfileStore implements ProfileStore {
  async load() {
    const raw = await tx<unknown>('profile', 'readonly', (s) => s.get('me'))
    return raw === undefined ? null : parseProfile(raw)
  }
  async save(p: UnoSecundoProfile) { await tx('profile', 'readwrite', (s) => s.put(p, 'me')) }
  async putBlob(k: string, b: Blob) { await tx('blobs', 'readwrite', (s) => s.put(b, k)) }
  async getBlob(k: string) { return (await tx<Blob | undefined>('blobs', 'readonly', (s) => s.get(k))) ?? null }
  async deleteBlob(k: string) { await tx('blobs', 'readwrite', (s) => s.delete(k)) }
  async putTensor(k: string, d: ArrayBuffer) { await tx('tensors', 'readwrite', (s) => s.put(d, k)) }
  async getTensor(k: string) { return (await tx<ArrayBuffer | undefined>('tensors', 'readonly', (s) => s.get(k))) ?? null }
  async clear() {
    for (const s of STORES) await tx(s, 'readwrite', (os) => os.clear())
  }
}

export function createProfileStore(): ProfileStore {
  return typeof indexedDB === 'undefined' ? new MemoryProfileStore() : new IdbProfileStore()
}
