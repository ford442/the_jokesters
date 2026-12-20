import { validatePersonalityRecord, personalityId, type PersonalityRecord } from './personalityRecord'

/**
 * Persistence for personality records, on the same paths as the rest of MemoryManager:
 * profile-namespaced localStorage, plus the HF dataset sync queue when cloud credentials are set
 * (`profile/personalities/<id>.json`). Records read back from either place are validated, so a
 * corrupt or foreign file can never reach a prompt or the tensor seeding.
 */

/** The slice of MemoryManager this store needs (keeps the store unit-testable). */
export interface PersonalityBackend {
  save(key: string, data: unknown): void
  load<T>(key: string): T | null
  remove(key: string): void
  /** Queue a cloud write; absent / no-op without credentials. */
  enqueueCloud?(filename: string, content: string): Promise<void>
  /** Read a cloud file; null when missing or no credentials. */
  loadCloud?(filename: string): Promise<string | null>
}

const INDEX_KEY = 'personality-index'
const recordKey = (id: string) => `personality-${id}`
export const personalityCloudPath = (id: string) => `profile/personalities/${id}.json`

export interface PersonalityIndexEntry {
  id: string
  name: string
  kind: PersonalityRecord['kind']
  updatedAt: number
}

function readIndex(backend: PersonalityBackend): PersonalityIndexEntry[] {
  const raw = backend.load<unknown>(INDEX_KEY)
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (e): e is PersonalityIndexEntry =>
      !!e && typeof e === 'object' && typeof (e as PersonalityIndexEntry).id === 'string' && typeof (e as PersonalityIndexEntry).name === 'string',
  )
}

export class PersonalityRecordStore {
  constructor(private readonly backend: PersonalityBackend) {}

  /** Saves locally; also queues a cloud write when `cloud` (default true) and a backend for it exist. */
  async save(record: PersonalityRecord, { cloud = true }: { cloud?: boolean } = {}): Promise<void> {
    const checked = validatePersonalityRecord(record)
    if (!checked.ok || !checked.record) throw new Error(`Invalid personality record: ${checked.errors.join('; ')}`)
    const r = checked.record
    this.backend.save(recordKey(r.id), r)
    const index = readIndex(this.backend).filter((e) => e.id !== r.id)
    index.push({ id: r.id, name: r.name, kind: r.kind, updatedAt: r.updatedAt })
    this.backend.save(INDEX_KEY, index)
    if (cloud && this.backend.enqueueCloud) {
      await this.backend.enqueueCloud(personalityCloudPath(r.id), JSON.stringify(r, null, 2))
    }
  }

  /** Local copy first; falls back to the cloud copy (and caches it locally). Null when missing or invalid. */
  async load(id: string): Promise<PersonalityRecord | null> {
    const key = personalityId(id)
    const local = validatePersonalityRecord(this.backend.load<unknown>(recordKey(key)))
    if (local.ok && local.record) return local.record
    if (!this.backend.loadCloud) return null
    try {
      const text = await this.backend.loadCloud(personalityCloudPath(key))
      if (!text) return null
      const cloud = validatePersonalityRecord(JSON.parse(text))
      if (!cloud.ok || !cloud.record) return null
      await this.save(cloud.record, { cloud: false })
      return cloud.record
    } catch (e) {
      console.warn('[personality] cloud load failed:', e)
      return null
    }
  }

  /** Most recently updated first. */
  list(): PersonalityIndexEntry[] {
    return readIndex(this.backend).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** Removes the local copy (the cloud copy, if any, is left for the dataset history). */
  remove(id: string): void {
    const key = personalityId(id)
    this.backend.remove(recordKey(key))
    this.backend.save(INDEX_KEY, readIndex(this.backend).filter((e) => e.id !== key))
  }
}

/** The id the user's own record lives under, per MemoryManager profile. */
export function userPersonalityId(profileName: string): string {
  return personalityId(`user-${profileName}`)
}
