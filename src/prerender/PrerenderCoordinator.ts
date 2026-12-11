import type { GroupChatManager, PrerenderedTurnText } from '../GroupChatManager'
import type { SynthesisOptions, SynthesizedAudio, TtsEngine } from '../audio/AudioEngine'
import type { SpeechQueue } from '../audio/SpeechQueue'
import { estimateAvailableVRAM } from '../utils/vramOverrides'
import { stripStageTokens } from '../visuals/propTokens'
import { stripForSpeakability } from '../chat/speakableText'
import { computePrerenderDepth, median, type PrerenderDepthBudget } from './adaptiveDepth'

export interface PrerenderedTurn {
  agentId: string
  agentName: string
  response: string
  sentences: string[]
  /** Epoch when this turn was generated — discard if generation invalidated */
  generation: number
  /** Writers' room: exact engine prompt / raw output to commit with addToHistory. */
  engineUser?: string
  engineResponse?: string
  /** TTS promises keyed by sentence index (filled eagerly after LLM) */
  audioPromises: Promise<SynthesizedAudio | null>[]
}

export interface PrerenderMetricsSnapshot {
  queueDepth: number
  generation: number
  filling: boolean
  cancelled: boolean
  depth: PrerenderDepthBudget
  /** Median gap between turn starts (ms), when queue was used */
  medianInterTurnGapMs: number | null
  /** Median time from turn start to first audio enqueue (ms) */
  medianTtfaMs: number | null
  lastInterTurnGapMs: number | null
  lastTtfaMs: number | null
  lastSource: 'prerender' | 'live' | null
  samples: number
}

type TurnOptions = { maxTokens?: number; seed?: number; hiddenInstruction?: string }

/**
 * Upper bound on how long `invalidateAndDrain` waits for a stale batch to unwind before the
 * caller generates live anyway (the batch is aborted + interrupted, so this is rarely reached).
 */
export const PRERENDER_DRAIN_TIMEOUT_MS = 4000

function settleWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    void p.then(
      () => { clearTimeout(timer); resolve(true) },
      () => { clearTimeout(timer); resolve(true) },
    )
  })
}

/**
 * Coordinates LLM turn prerender + TTS sentence prep with cancel/epoch safety.
 *
 * Flow: fillInitial / refill → turns[] with audioPromises → takeTurn → play
 * Cancel bumps generation so in-flight work is dropped (no double history).
 */
export class PrerenderCoordinator {
  private turns: PrerenderedTurn[] = []
  private generation = 0
  private filling = false
  private cancelled = false
  private depth: PrerenderDepthBudget = computePrerenderDepth(4096)
  /**
   * Identity of the refill that owns the refill slot. A token (not the promise) so a refill whose
   * body settles synchronously can still release the slot it was given.
   */
  private refillTicket: object | null = null
  /** The batch generation running on the engine right now (initial fill or refill), if any. */
  private inFlight: { promise: Promise<unknown>; controller: AbortController } | null = null

  private interTurnGaps: number[] = []
  private ttfaSamples: number[] = []
  private lastTurnEndAt: number | null = null
  private lastInterTurnGapMs: number | null = null
  private lastTtfaMs: number | null = null
  private lastSource: 'prerender' | 'live' | null = null

  private readonly maxMetricSamples = 40

  constructor(
    private readonly manager: GroupChatManager,
    private readonly audioEngine: TtsEngine,
    private readonly speechQueue: SpeechQueue,
  ) {}

  getDepth(): PrerenderDepthBudget {
    return this.depth
  }

  getQueueDepth(): number {
    return this.turns.length
  }

  isFilling(): boolean {
    return this.filling
  }

  /** Probe VRAM and set adaptive depth (call once per scene start). */
  async configureForDevice(): Promise<PrerenderDepthBudget> {
    let vram = 0
    try {
      vram = await estimateAvailableVRAM()
    } catch {
      vram = 0
    }
    this.depth = computePrerenderDepth(vram)
    console.log(`[Prerender] Adaptive depth: ${this.depth.reason}`)
    return this.depth
  }

  /**
   * Invalidate all queued turns + TTS cache. In-flight LLM/TTS results with
   * old generation ids are dropped when they complete.
   */
  cancel(reason = 'cancel'): void {
    this.generation++
    this.cancelled = true
    this.turns = []
    this.filling = false
    this.refillTicket = null
    this.inFlight?.controller.abort()
    this.speechQueue.clearPrerendered()
    console.log(`[Prerender] Cancelled (gen=${this.generation}): ${reason}`)
  }

  /**
   * Soft invalidation for an interrupt that changes what the *next* turn should be (audience
   * vote, human turn): bumps the epoch and drops queued turns + TTS cache like `cancel`, but the
   * scene keeps going — later refills still run (`cancel` leaves the coordinator inert until
   * `beginScene`).
   */
  invalidate(reason = 'invalidate'): void {
    this.generation++
    this.turns = []
    // The stale batch still occupies the engine: it keeps the refill slot (refillTicket) until it
    // settles, so no new refill starts beside it; `filling` only tracks the current generation.
    this.filling = false
    this.inFlight?.controller.abort()
    this.speechQueue.clearPrerendered()
    console.log(`[Prerender] Invalidated (gen=${this.generation}): ${reason}`)
  }

  /**
   * `invalidate`, then wait (bounded) for any batch still generating to stop, so the live turn
   * that follows never runs on the engine concurrently with a stale prerender batch. The batch is
   * aborted between turns and its current generation interrupted. Resolves true when nothing was
   * left running, false when the wait timed out.
   */
  async invalidateAndDrain(reason = 'invalidate', timeoutMs = PRERENDER_DRAIN_TIMEOUT_MS): Promise<boolean> {
    this.invalidate(reason)
    return this.drain(timeoutMs, true)
  }

  /** Wait (bounded) for the in-flight batch, optionally interrupting its current generation. */
  async drain(timeoutMs = PRERENDER_DRAIN_TIMEOUT_MS, interrupt = false): Promise<boolean> {
    const running = this.inFlight
    if (!running) return true
    if (interrupt) {
      running.controller.abort()
      try {
        await (this.manager as Partial<Pick<GroupChatManager, 'interrupt'>>).interrupt?.()
      } catch { /* non-fatal: the batch still stops at its next turn boundary */ }
    }
    return settleWithin(running.promise, timeoutMs)
  }

  /** True while a batch is generating on the engine (initial fill or refill). */
  hasBatchInFlight(): boolean {
    return this.inFlight !== null
  }

  private track<T>(promise: Promise<T>, controller: AbortController): Promise<T> {
    const entry = { promise, controller }
    this.inFlight = entry
    void promise.then(
      () => { if (this.inFlight === entry) this.inFlight = null },
      () => { if (this.inFlight === entry) this.inFlight = null },
    )
    return promise
  }

  /** Soft reset for a new scene without discarding metrics history. */
  beginScene(): void {
    this.cancel('new scene')
    this.cancelled = false
    this.lastTurnEndAt = null
  }

  /**
   * Blocking initial fill at scene start. Returns how many turns are ready.
   * Graceful: returns 0 on failure / depth 0 (caller uses live generation).
   */
  async fillInitial(
    initialPrompt: string,
    options: TurnOptions = {},
  ): Promise<number> {
    if (this.depth.initialTurns <= 0) {
      console.log('[Prerender] Skipping initial fill (adaptive depth 0)')
      return 0
    }

    // A stale batch from the previous scene must not share the engine with this one.
    if (this.inFlight) await this.drain(PRERENDER_DRAIN_TIMEOUT_MS, true)

    const gen = this.generation
    this.cancelled = false
    this.filling = true

    try {
      const controller = new AbortController()
      const raw = await this.track(
        this.manager.prerenderTurns(initialPrompt, this.depth.initialTurns, { ...options, signal: controller.signal }),
        controller,
      )
      if (gen !== this.generation || this.cancelled) {
        console.log('[Prerender] Initial fill discarded (stale generation)')
        return 0
      }

      const prepared = raw.map((t) => this.attachAudio(t, gen, options))
      this.turns.push(...prepared)
      // Kick TTS for first turn aggressively
      if (this.turns[0]) {
        void Promise.all(this.turns[0].audioPromises)
      }
      return this.turns.length
    } catch (e) {
      console.error('[Prerender] Initial fill failed — live fallback:', e)
      return 0
    } finally {
      if (gen === this.generation) this.filling = false
    }
  }

  /**
   * Non-blocking refill when queue is low. Safe to call every turn end.
   */
  refillInBackground(continuePrompt: string, options: TurnOptions = {}): void {
    if (this.depth.batchSize <= 0) return
    if (this.turns.length >= this.depth.minQueue && this.depth.minQueue > 0) return
    if (this.turns.length >= Math.max(this.depth.minQueue, 1) && this.depth.minQueue === 0) {
      // Already have something and no min — skip
      if (this.turns.length > 0) return
    }
    if (this.filling || this.refillTicket) return
    if (this.cancelled) return

    const gen = this.generation
    this.filling = true
    const controller = new AbortController()
    const ticket = {}
    this.refillTicket = ticket
    void (async () => {
      try {
        const raw = await this.track(
          this.manager.prerenderTurns(continuePrompt, this.depth.batchSize, { ...options, signal: controller.signal }),
          controller,
        )
        if (gen !== this.generation || this.cancelled) {
          console.log('[Prerender] Background refill discarded (stale)')
          return
        }
        const prepared = raw.map((t) => this.attachAudio(t, gen, options))
        this.turns.push(...prepared)
        console.log(
          `[Prerender] Refilled +${prepared.length} (queue=${this.turns.length})`,
        )
      } catch (e) {
        console.error('[Prerender] Background refill failed:', e)
      } finally {
        if (gen === this.generation) this.filling = false
        // Only release our own slot: after a cancel a newer refill may already own it.
        if (this.refillTicket === ticket) this.refillTicket = null
      }
    })()
  }

  /**
   * Pop next ready turn, or null → caller should live-generate.
   * Filters stale generation ids.
   */
  takeTurn(): PrerenderedTurn | null {
    while (this.turns.length > 0) {
      const t = this.turns.shift()!
      if (t.generation === this.generation && !this.cancelled) {
        this.lastSource = 'prerender'
        return t
      }
    }
    this.lastSource = null
    return null
  }

  /** Mark that live generation was used (metrics). */
  markLiveSource(): void {
    this.lastSource = 'live'
  }

  /** Call when a turn's first audio is enqueued. */
  recordTtfa(startedAt: number): void {
    const ms = performance.now() - startedAt
    this.lastTtfaMs = ms
    this.ttfaSamples.push(ms)
    if (this.ttfaSamples.length > this.maxMetricSamples) this.ttfaSamples.shift()
  }

  /**
   * Call at the start of each turn after the previous finished.
   * Records gap from previous turn end → this start.
   */
  markTurnStart(): number {
    const now = performance.now()
    if (this.lastTurnEndAt != null) {
      const gap = now - this.lastTurnEndAt
      this.lastInterTurnGapMs = gap
      this.interTurnGaps.push(gap)
      if (this.interTurnGaps.length > this.maxMetricSamples) this.interTurnGaps.shift()
    }
    return now
  }

  markTurnEnd(): void {
    this.lastTurnEndAt = performance.now()
  }

  getMetrics(): PrerenderMetricsSnapshot {
    return {
      queueDepth: this.turns.length,
      generation: this.generation,
      filling: this.filling,
      cancelled: this.cancelled,
      depth: this.depth,
      medianInterTurnGapMs: median(this.interTurnGaps),
      medianTtfaMs: median(this.ttfaSamples),
      lastInterTurnGapMs: this.lastInterTurnGapMs,
      lastTtfaMs: this.lastTtfaMs,
      lastSource: this.lastSource,
      samples: this.interTurnGaps.length,
    }
  }

  /**
   * Resolve audio for a sentence: use turn's prerender promise if present,
   * else SpeechQueue keyed cache / live synth.
   */
  async resolveSentenceAudio(
    turn: PrerenderedTurn | null,
    sentenceIndex: number,
    text: string,
    agentId: string,
    options: SynthesisOptions,
  ): Promise<SynthesizedAudio | null> {
    const clean = stripForSpeakability(text).trim()
    if (!clean) return null

    if (turn && turn.generation === this.generation && sentenceIndex < turn.audioPromises.length) {
      try {
        const buf = await turn.audioPromises[sentenceIndex]
        if (buf) return buf
      } catch {
        /* fall through to live */
      }
    }

    return this.speechQueue.synthesizeOrTakeCached(clean, agentId, options)
  }

  private attachAudio(
    t: PrerenderedTurnText,
    gen: number,
    options: TurnOptions,
  ): PrerenderedTurn {
    const synthOpts: SynthesisOptions = {
      steps: 16,
      seed: options.seed,
      speed: 1.0,
    }
    const sentences = t.sentences.length > 0 ? t.sentences : [t.response].filter(Boolean)
    const limited = sentences.slice(0, Math.max(1, this.depth.maxSentences))
    // Also queue remainder as live-on-demand but still list full sentences for display
    const audioPromises = sentences.map((s, i) => {
      if (i >= limited.length) {
        return Promise.resolve(null) // synthesize at play time
      }
      const clean = stripForSpeakability(s).trim()
      if (!clean) return Promise.resolve(null)
      return this.speechQueue.prerenderOne(clean, t.agentId, synthOpts)
    })

    return {
      agentId: t.agentId,
      agentName: t.agentName,
      response: t.response,
      engineUser: t.engineUser,
      engineResponse: t.engineResponse,
      sentences,
      generation: gen,
      audioPromises,
    }
  }
}
