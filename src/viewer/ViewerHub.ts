/**
 * One per app run: the viewer's senses + their Uno Secundo profile. Handed to the Director as
 * `callbacks.viewer` so any mode can look at / listen to the person watching.
 *
 * It also fills `profile.neural` with embeddings of the viewer, each a `TensorRef` plus an
 * ArrayBuffer in the store under the same name:
 *   face_embedding    — who they are (recognises a returning viewer)
 *   voice_embedding   — how they sound (from the stored mic sample)
 *   voice_clone_print — what the double's voice is cloned from (see DoubleVoice.ts)
 *   persona_embedding — what they say: one row per line, `[...facts, ...quotes]` order
 * Everything is computed and kept on this device.
 */
import { SemanticSearch, TEXT_EMBEDDING_DIM } from '../utils/SemanticSearch'
import { ViewerSenses, type ViewerImage } from './ViewerSenses'
import { VOICE_PRINT, VOICE_PRINT_SOURCE } from './cloning/cloningModels'
import type { Cloner } from './cloning/VoiceCloner'
import { DoubleVoice } from './DoubleVoice'
import {
  cosineSimilarity,
  FACE_DIFFERENT_BELOW,
  FACE_EMBEDDING,
  FACE_SOURCE,
  PERSONA_EMBEDDING,
  VOICE_EMBEDDING,
  VOICE_SOURCE,
} from './embeddings/embeddingModels'
import type { Embedder } from './embeddings/ViewerEmbedder'
import { createProfileStore, MemoryProfileStore, type ProfileStore } from './profileStore'
import { emptyProfile, ProfileOps, type TensorRef, type UnoSecundoProfile } from './unoSecundoProfile'
import { styleForPitch } from './voicePitch'

/** Bump when `SemanticSearch.embed` changes what a vector means. */
export const PERSONA_SOURCE = 'semantic-search/hashed-tf@1'

const loadViewerEmbedder = async (): Promise<Embedder> => new (await import('./embeddings/ViewerEmbedder')).ViewerEmbedder()

export class ViewerHub {
  readonly senses: ViewerSenses
  /** How the double sounds; follows whichever profile is current. */
  readonly doubleVoice: DoubleVoice
  private profile: UnoSecundoProfile = emptyProfile()
  private listeners = new Set<(p: UnoSecundoProfile) => void>()
  private ready: Promise<void>
  private saveChain: Promise<void> = Promise.resolve()
  /** Where the current profile lives: the saved store, or memory while a guest sits in. */
  private active: ProfileStore
  private guest: { owner: UnoSecundoProfile } | null = null
  /** Bumped whenever the profile changes hands, so slow captures never land in the wrong one. */
  private epoch = 0
  private embedder: Promise<Embedder> | null = null
  private embedderHolds = 0
  private lastFace: { dataUrl: string; vector: Promise<Float32Array | null> } | null = null

  constructor(
    readonly store: ProfileStore = createProfileStore(),
    senses = new ViewerSenses(),
    private readonly loadEmbedder: () => Promise<Embedder> = loadViewerEmbedder,
    loadCloner?: () => Promise<Cloner>,
    canClone?: () => boolean,
  ) {
    this.senses = senses
    this.doubleVoice = new DoubleVoice(this, loadCloner, canClone)
    this.active = store
    this.ready = store
      .load()
      .then((p) => { if (p && this.epoch === 0) this.setLocal(p) })
      .catch((e) => console.warn('[UnoSecundo] profile load failed:', e))
  }

  whenReady(): Promise<void> { return this.ready }
  getProfile(): UnoSecundoProfile { return this.profile }
  latestImage(): ViewerImage | null { return this.senses.latestImage() }

  onProfileChange(fn: (p: UnoSecundoProfile) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private setLocal(p: UnoSecundoProfile) {
    this.profile = p
    for (const fn of this.listeners) fn(p)
  }

  /** Run store writes one at a time, in order. */
  private enqueue(job: () => Promise<void>): Promise<void> {
    this.saveChain = this.saveChain.then(job).catch((e) => console.warn('[UnoSecundo] profile save failed:', e))
    return this.saveChain
  }

  /** Apply an update and persist it (saves are serialized). */
  update(fn: (p: UnoSecundoProfile) => UnoSecundoProfile): Promise<void> {
    const next = fn(this.profile)
    if (next === this.profile) return this.saveChain
    this.setLocal(next)
    const store = this.active
    // Save the newest state, not `next`: a tensor write queued earlier may have added its ref since.
    return this.enqueue(() => store.save(store === this.active ? this.profile : next))
  }

  /**
   * Record a mic sample, keep the raw audio locally and measure the voice. Replaces an earlier
   * sample; null (and nothing changes) when no voice was heard or the profile changed hands.
   */
  async captureVoice(ms = 5000): Promise<UnoSecundoProfile['voice'] | null> {
    const epoch = this.epoch
    const { blob, pitchHz, rate } = await this.senses.recordVoiceSample(ms)
    if (pitchHz === null || epoch !== this.epoch) return null
    const sampleKey = `voice-${Date.now()}`
    const store = this.active
    await this.enqueue(async () => { if (epoch === this.epoch) await store.putBlob(sampleKey, blob) })
    if (epoch !== this.epoch) return null
    const old = this.profile.voice.sampleKey
    const voice = { pitchHz, rate: rate ?? undefined, style: styleForPitch(pitchHz) ?? undefined, sampleKey }
    await this.update((p) => ProfileOps.setVoice(p, voice))
    if (old && old !== sampleKey) await this.enqueue(() => store.deleteBlob(old))
    return voice
  }

  // ── Who is watching ────────────────────────────────────────────────────────────────────────

  /**
   * Hand the seat to someone else: an empty, memory-only profile. The saved profile is neither
   * changed nor shown until the returned function (or {@link endGuest}) gives the seat back.
   */
  startGuest(): () => void {
    const session = { owner: this.guest?.owner ?? this.profile }
    this.guest = session
    this.epoch++
    this.active = new MemoryProfileStore()
    this.setLocal(emptyProfile())
    return () => { if (this.guest === session) this.endGuest() }
  }

  /** Back to the saved profile; no-op when no guest is sitting in. */
  endGuest(): void {
    if (!this.guest) return
    const { owner } = this.guest
    this.guest = null
    this.epoch++
    this.active = this.store
    this.setLocal(owner)
  }

  /**
   * True when the photo clearly shows a different person than the saved profile. False when it is
   * them, and also when there is no telling (no face, nothing to compare with, model unavailable).
   */
  async looksLikeSomeoneElse(dataUrl: string): Promise<boolean> {
    try {
      const [known, seen] = [await this.knownFace(), await this.embedFace(dataUrl)]
      return !!known && !!seen && cosineSimilarity(known, seen) < FACE_DIFFERENT_BELOW
    } catch (e) {
      console.warn('[UnoSecundo] face check unavailable:', e)
      return false
    }
  }

  /** Remember this face as the profile's. Keeps an existing one unless `replace`. */
  async rememberFace(dataUrl: string, replace = false): Promise<void> {
    if (!replace && this.currentTensor(FACE_EMBEDDING, FACE_SOURCE)) return
    const epoch = this.epoch
    try {
      const face = await this.embedFace(dataUrl)
      if (face) await this.putTensor(epoch, FACE_EMBEDDING, face, [face.length], FACE_SOURCE)
    } catch (e) {
      console.warn('[UnoSecundo] face embedding failed:', e)
    }
  }

  /** Embed the stored mic sample unless that has been done (or nobody was heard in it). */
  async rememberVoice(): Promise<void> {
    const { sampleKey, pitchHz } = this.profile.voice
    if (!sampleKey || !pitchHz || this.currentTensor(VOICE_EMBEDDING, VOICE_SOURCE)) return
    const epoch = this.epoch
    try {
      const sample = await this.active.getBlob(sampleKey)
      const voice = sample && (await (await this.getEmbedder()).embedVoice(sample))
      if (voice && this.profile.voice.sampleKey === sampleKey) {
        await this.putTensor(epoch, VOICE_EMBEDDING, voice, [voice.length], VOICE_SOURCE, sampleKey)
      }
    } catch (e) {
      console.warn('[UnoSecundo] voice embedding failed:', e)
    }
  }

  /** The stored voice print, or the one `make` finds in the stored sample (which is then stored). */
  async voicePrint(make: (sample: Blob) => Promise<Float32Array>): Promise<Float32Array | null> {
    const { sampleKey } = this.profile.voice
    if (!sampleKey) return null
    const epoch = this.epoch
    const store = this.active
    const ref = this.currentTensor(VOICE_PRINT, VOICE_PRINT_SOURCE)
    const data = ref && (await store.getTensor(ref.key))
    if (data) return new Float32Array(data)
    const sample = await store.getBlob(sampleKey)
    const print = sample && (await make(sample))
    if (!print || epoch !== this.epoch || this.profile.voice.sampleKey !== sampleKey) return null
    await this.putTensor(epoch, VOICE_PRINT, print, [print.length], VOICE_PRINT_SOURCE, sampleKey)
    return print
  }

  /** Embed everything the viewer has said so far. */
  async rememberWords(): Promise<void> {
    const lines = [...this.profile.facts, ...this.profile.quotes]
    if (!lines.length) return
    const rows = new Float32Array(lines.length * TEXT_EMBEDDING_DIM)
    lines.forEach((line, i) => rows.set(SemanticSearch.embed(line), i * TEXT_EMBEDDING_DIM))
    await this.putTensor(this.epoch, PERSONA_EMBEDDING, rows, [lines.length, TEXT_EMBEDDING_DIM], PERSONA_SOURCE)
  }

  private currentTensor(name: string, source: string): TensorRef | undefined {
    return this.profile.neural.tensors.find((t) => t.name === name && t.source === source)
  }

  /** The saved face, or — for profiles without a usable one — the newest stored photo's. */
  private async knownFace(): Promise<Float32Array | null> {
    const { photos } = this.profile
    const ref = this.currentTensor(FACE_EMBEDDING, FACE_SOURCE)
    const data = ref && (await this.active.getTensor(ref.key))
    if (data) return new Float32Array(data)
    for (const photo of [...photos].reverse()) {
      const face = await this.embedFace(photo.dataUrl)
      if (face) return face
    }
    return null
  }

  /** Remembers the last photo's result: checking and then remembering a face embeds it once. */
  private embedFace(dataUrl: string): Promise<Float32Array | null> {
    if (this.lastFace?.dataUrl !== dataUrl) {
      const vector = this.getEmbedder().then((e) => e.embedFace(dataUrl))
      const entry = { dataUrl, vector }
      this.lastFace = entry
      vector.catch(() => { if (this.lastFace === entry) this.lastFace = null })
    }
    return this.lastFace!.vector
  }

  /** `sampleKey`: the voice sample the tensor describes; it is dropped when that was replaced. */
  private putTensor(epoch: number, name: string, data: Float32Array, shape: number[], source: string, sampleKey?: string): Promise<void> {
    const store = this.active
    const stale = () => epoch !== this.epoch || (sampleKey !== undefined && sampleKey !== this.profile.voice.sampleKey)
    return this.enqueue(async () => {
      if (stale()) return
      await store.putTensor(name, data.slice().buffer)
      // The profile may have changed hands during the write; "Forget me" then clears right after us.
      if (stale()) return
      const ref: TensorRef = { name, shape, dtype: 'float32', key: name, source, createdAt: Date.now() }
      this.setLocal(ProfileOps.addTensorRef(this.profile, ref))
      await store.save(this.profile)
    })
  }

  private getEmbedder(): Promise<Embedder> {
    if (!this.embedder) {
      const loading = this.loadEmbedder()
      this.embedder = loading
      loading.catch(() => { if (this.embedder === loading) this.embedder = null })
    }
    return this.embedder
  }

  /** Keep the embedding worker loaded while a mode runs; the last release frees it. */
  holdEmbedder(): () => void {
    this.embedderHolds++
    let released = false
    return () => {
      if (released) return
      released = true
      if (--this.embedderHolds === 0) this.releaseEmbedder()
    }
  }

  private releaseEmbedder(): void {
    this.embedder?.then((e) => e.dispose()).catch(() => { /* never loaded */ })
    this.embedder = null
    this.lastFace = null
  }

  /** "Forget me": wipe the profile, media and tensors, and drop any capture still in flight. */
  async forget(): Promise<void> {
    this.epoch++
    this.lastFace = null
    if (this.guest) this.guest.owner = emptyProfile()
    this.setLocal(emptyProfile())
    const stores = new Set([this.store, this.active])
    const cleared = this.saveChain.then(async () => { for (const s of stores) await s.clear() })
    this.saveChain = cleared.catch(() => { /* reported to the caller below */ })
    await cleared
  }

  dispose(): void {
    this.doubleVoice.dispose()
    this.releaseEmbedder()
    this.senses.dispose()
    this.listeners.clear()
  }
}
