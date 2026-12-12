/**
 * One per app run: the viewer's senses + their Uno Secundo profile. Handed to the Director as
 * `callbacks.viewer` so any mode can look at / listen to the person watching.
 */
import { ViewerSenses, type ViewerImage } from './ViewerSenses'
import { createProfileStore, type ProfileStore } from './profileStore'
import { emptyProfile, ProfileOps, type UnoSecundoProfile } from './unoSecundoProfile'
import { styleForPitch } from './voicePitch'

export class ViewerHub {
  readonly senses: ViewerSenses
  private profile: UnoSecundoProfile = emptyProfile()
  private listeners = new Set<(p: UnoSecundoProfile) => void>()
  private ready: Promise<void>
  private saveChain: Promise<void> = Promise.resolve()

  constructor(readonly store: ProfileStore = createProfileStore(), senses = new ViewerSenses()) {
    this.senses = senses
    this.ready = store
      .load()
      .then((p) => { if (p) this.setLocal(p) })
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

  /** Apply an update and persist it (saves are serialized). */
  update(fn: (p: UnoSecundoProfile) => UnoSecundoProfile): Promise<void> {
    const next = fn(this.profile)
    if (next === this.profile) return this.saveChain
    this.setLocal(next)
    this.saveChain = this.saveChain
      .then(() => this.store.save(next))
      .catch((e) => console.warn('[UnoSecundo] profile save failed:', e))
    return this.saveChain
  }

  /** Record a mic sample, keep the raw audio locally, match the nearest hosted voice style. */
  async captureVoice(ms = 5000): Promise<UnoSecundoProfile['voice']> {
    const { blob, pitchHz } = await this.senses.recordVoiceSample(ms)
    const sampleKey = `voice-${Date.now()}`
    await this.store.putBlob(sampleKey, blob)
    const voice = { pitchHz: pitchHz ?? undefined, style: styleForPitch(pitchHz) ?? undefined, sampleKey }
    await this.update((p) => ProfileOps.setVoice(p, voice))
    return this.profile.voice
  }

  /** "Forget me": wipe the profile, media and any tensors. */
  async forget(): Promise<void> {
    await this.saveChain
    await this.store.clear()
    this.setLocal(emptyProfile())
  }

  dispose(): void {
    this.senses.dispose()
    this.listeners.clear()
  }
}
