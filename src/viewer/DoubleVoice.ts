/**
 * The voice of the viewer's double. Follows the current profile: the nearest Supertonic style with
 * its speed and pitch adjusted and, while someone {@link hold}s it, real voice cloning from the
 * recorded sample. Whenever cloning is unavailable or fails, the adjusted style speaks instead.
 */
import { DEFAULT_VOICE_STYLE, setVoiceFx, setVoiceOverride } from '../audio/voiceMap'
import { wasmThreadCount } from '../utils/crossOriginIsolation'
import { CLONE_MAX_THREADS, CLONE_MIN_THREADS } from './cloning/cloningModels'
import type { Cloner } from './cloning/VoiceCloner'
import { UNO_SECUNDO_AGENT_ID, type UnoSecundoProfile } from './unoSecundoProfile'
import { matchVoice } from './voicePitch'

/** Allowed on top of a line's own length before its conversion counts as too slow. */
const CONVERT_GRACE_MS = 2000

export interface DoubleVoiceSource {
  getProfile(): UnoSecundoProfile
  onProfileChange(fn: () => void): () => void
  /** The stored voice print, or the one `make` finds in the stored sample. */
  voicePrint(make: (sample: Blob) => Promise<Float32Array>): Promise<Float32Array | null>
}

export const loadVoiceCloner = async (): Promise<Cloner> => new (await import('./cloning/VoiceCloner')).VoiceCloner()

/** Converting needs threads to keep up with playback. */
export function canCloneVoices(): boolean {
  return wasmThreadCount(globalThis.crossOriginIsolated === true, navigator.hardwareConcurrency ?? 1, CLONE_MAX_THREADS) >= CLONE_MIN_THREADS
}

interface Clone { sampleKey: string; print: Float32Array; cloner: Cloner }

export class DoubleVoice {
  private holds = 0
  private cloner: Promise<Cloner> | null = null
  private clone: Clone | null = null
  /** The latest attempt to clone; a failed one is not repeated until the next hold or sample. */
  private attempt: { sampleKey: string; done: Promise<void> } | null = null
  private lastLine: Promise<unknown> = Promise.resolve()
  private stopFollowing: () => void

  constructor(
    private readonly source: DoubleVoiceSource,
    private readonly loadCloner: () => Promise<Cloner> = loadVoiceCloner,
    private readonly supported: () => boolean = canCloneVoices,
  ) {
    this.stopFollowing = source.onProfileChange(() => this.follow())
    this.apply()
  }

  /** Get the clone ready and keep it loaded; the last release frees it. */
  hold(): () => void {
    this.holds++
    this.prepare()
    let released = false
    return () => {
      if (released) return
      released = true
      if (--this.holds === 0) this.unload()
    }
  }

  /** Waits for cloning to be set up. True when the double now speaks in the viewer's own voice. */
  async ready(): Promise<boolean> {
    await this.attempt?.done
    return this.clone !== null
  }

  private follow(): void {
    const { sampleKey } = this.source.getProfile().voice
    if (this.clone?.sampleKey !== sampleKey) this.clone = null
    if (this.attempt?.sampleKey !== sampleKey) this.attempt = null
    this.apply()
    if (this.holds) this.prepare()
  }

  private apply(): void {
    const { voice } = this.source.getProfile()
    const match = matchVoice(voice)
    const clone = this.clone
    setVoiceOverride(UNO_SECUNDO_AGENT_ID, match?.style ?? DEFAULT_VOICE_STYLE)
    setVoiceFx(UNO_SECUNDO_AGENT_ID, match && {
      id: `${match.pitch}|${match.speed}|${clone?.sampleKey ?? ''}`,
      pitch: match.pitch,
      speed: match.speed,
      convert: clone ? (audio, rate) => this.convert(clone, audio, rate) : undefined,
    })
  }

  private prepare(): void {
    const { sampleKey, pitchHz } = this.source.getProfile().voice
    if (!sampleKey || !pitchHz || this.attempt?.sampleKey === sampleKey || !this.supported()) return
    const done = this.setUp(sampleKey).catch((e) => console.warn('[UnoSecundo] voice cloning unavailable, using the nearest style:', e))
    this.attempt = { sampleKey, done }
  }

  private async setUp(sampleKey: string): Promise<void> {
    const loading = (this.cloner ??= this.loadCloner())
    loading.catch(() => { if (this.cloner === loading) this.cloner = null })
    const cloner = await loading
    const print = await this.source.voicePrint((sample) => cloner.print(sample))
    if (!print) return
    await cloner.load()
    if (this.cloner !== loading || this.source.getProfile().voice.sampleKey !== sampleKey) return
    this.clone = { sampleKey, print, cloner }
    this.apply()
  }

  /** One line at a time, so that waiting for earlier lines does not count as being slow. */
  private convert(clone: Clone, audio: Float32Array, sampleRate: number): Promise<{ audioData: Float32Array; sampleRate: number } | null> {
    const line = this.lastLine.then(async () => {
      if (this.clone !== clone) return null
      let timer: ReturnType<typeof setTimeout> | undefined
      const tooSlow = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('slower than real time')), CONVERT_GRACE_MS + (audio.length / sampleRate) * 1000)
      })
      try {
        return await Promise.race([clone.cloner.convert(audio, sampleRate, clone.print), tooSlow])
      } catch (e) {
        if (this.clone === clone) {
          console.warn('[UnoSecundo] voice cloning stopped, using the nearest style:', e)
          this.clone = null
          this.apply()
        }
        return null
      } finally {
        clearTimeout(timer)
      }
    })
    this.lastLine = line
    return line
  }

  private unload(): void {
    this.cloner?.then((c) => c.dispose()).catch(() => { /* never loaded */ })
    this.cloner = null
    this.clone = null
    this.attempt = null
    this.apply()
  }

  dispose(): void {
    this.stopFollowing()
    this.unload()
  }
}
