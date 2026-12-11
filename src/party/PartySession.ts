/**
 * Party mode (#307) — one app run's local live-show state: pending audience votes, the
 * directive applied to the current turn, and the human performer's slot in the turn order.
 *
 * Shared by the Director (registered modes) and the classic improv loop. Both drive it at
 * turn boundaries only:
 *
 *   takeSpeakerVote()  — rotation turns: who speaks next (removes next_speaker ballots)
 *   beginTurn()        — pulls steering ballots (topic / roast / genre) into the in-flight
 *                        directive; idempotent until endTurn(), so votes cast *during* a turn
 *                        wait for the next one instead of being silently consumed
 *   endTurn()          — the turn finished (or failed): drop the in-flight directive
 *   awaitHumanLine()   — when a human queued "my turn": wait (bounded) for their line
 *
 * No DOM. UI subscribes via `subscribe()`; chat-log / applause side effects go through the
 * `onApplied` sink so every turn path announces a landed vote the same way.
 */
import {
  BallotBox,
  ROAST_THE_AUDIENCE,
  STEERING_VOTE_KINDS,
  isEmptyDirective,
  isPartyVoteKind,
  sanitizeVoteText,
  type PartyBallot,
  type PartyDirective,
  type PartyVoteKind,
  type VoteTally,
} from './partyVotes'

/** How long the show waits for a human line before passing the mic back (no dead air). */
export const DEFAULT_HUMAN_TURN_TIMEOUT_MS = 45_000

/** Longest human line accepted into history (the rest is cut). */
export const MAX_HUMAN_LINE = 240

export const DEFAULT_HUMAN_NAME = 'Guest Star'

export interface PartySessionSinks {
  /** A directive landed on a turn (first time only — not on every idempotent beginTurn). */
  onApplied?: (directive: PartyDirective) => void
}

export interface PartySessionOptions {
  humanTurnTimeoutMs?: number
  /** Timer seam for tests. Defaults to `setTimeout` / `clearTimeout`. */
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface PartyStateView {
  ballots: PartyBallot[]
  tallies: Record<PartyVoteKind, VoteTally>
  inFlight: PartyDirective | null
  standingGenre: string | null
  humanQueued: boolean
  awaitingHuman: boolean
  humanName: string
  /** `performance.now()`-free deadline in ms since epoch, or null when not awaiting. */
  humanDeadline: number | null
}

/** Versioned, JSON-safe party state for the live-session snapshot. */
export interface PartySnapshot {
  ballots: PartyBallot[]
  standingGenre: string | null
  humanQueued: boolean
  humanName: string
}

export interface TurnDirective {
  directive: PartyDirective
  /** True the first time this directive was handed out (announce / cheer exactly once). */
  fresh: boolean
}

export class PartySession {
  private readonly box = new BallotBox()
  private inFlight: PartyDirective | null = null
  private standingGenre: string | null = null
  private humanQueued = false
  private humanName = DEFAULT_HUMAN_NAME
  private waiter: { resolve: (line: string | null) => void; timer: unknown; deadline: number } | null = null
  private readonly listeners = new Set<(state: PartyStateView) => void>()
  private sinks: PartySessionSinks = {}
  private readonly humanTimeoutMs: number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void

  constructor(options: PartySessionOptions = {}) {
    this.humanTimeoutMs = options.humanTurnTimeoutMs ?? DEFAULT_HUMAN_TURN_TIMEOUT_MS
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
  }

  setSinks(sinks: PartySessionSinks): void {
    this.sinks = sinks
  }

  // --- Votes ---------------------------------------------------------------------------

  castVote(voter: string, kind: PartyVoteKind, value: string): ReturnType<BallotBox['cast']> {
    const result = this.box.cast(voter, kind, value)
    if (result !== 'rejected') this.emit()
    return result
  }

  /** True when some vote is waiting for a turn boundary (optionally of the given kinds). */
  hasPendingVotes(kinds: readonly PartyVoteKind[] = STEERING_VOTE_KINDS): boolean {
    return kinds.some((k) => this.box.has(k))
  }

  /** Pending votes that would change *the next turn* — the prerender queue is stale if so. */
  hasPendingTurnChange(): boolean {
    return this.box.has() || this.humanQueued
  }

  clearVotes(): void {
    this.box.clear()
    this.emit()
  }

  /**
   * Rotation turns only: the voted next speaker (validated against `rosterIds`), removing the
   * next_speaker ballots. A vote for someone not on the roster is dropped, not carried forward.
   */
  takeSpeakerVote(rosterIds: readonly string[]): string | null {
    if (!this.box.has('next_speaker')) return null
    const winner = this.box.take('next_speaker')
    this.emit()
    if (!winner || !rosterIds.includes(winner)) return null
    this.sinks.onApplied?.({ nextSpeakerId: winner })
    return winner
  }

  /**
   * Steering directive for the turn being generated now. The first call per turn moves pending
   * topic / roast / genre ballots in-flight; later calls in the same turn return the same
   * directive with `fresh: false`. Returns null when nothing is in flight.
   */
  beginTurn(rosterIds: readonly string[]): TurnDirective | null {
    if (this.inFlight) return { directive: this.inFlight, fresh: false }
    if (!this.hasPendingVotes()) return null
    const d: PartyDirective = {}
    const topic = this.box.take('topic')
    if (topic) d.topic = topic
    const roast = this.box.take('roast_target')
    if (roast && (roast === ROAST_THE_AUDIENCE || rosterIds.includes(roast))) d.roastTargetId = roast
    const genre = this.box.take('genre')
    if (genre) {
      d.genre = genre
      this.standingGenre = genre
    }
    this.emit()
    if (isEmptyDirective(d)) return null
    this.inFlight = d
    this.sinks.onApplied?.(d)
    this.emit()
    return { directive: d, fresh: true }
  }

  /** The turn that carried the in-flight directive is over (spoken, failed or stopped). */
  endTurn(): void {
    if (!this.inFlight) return
    this.inFlight = null
    this.emit()
  }

  getInFlight(): PartyDirective | null {
    return this.inFlight
  }

  /** Last genre the audience picked this scene (classic improv re-applies it every turn). */
  getStandingGenre(): string | null {
    return this.standingGenre
  }

  // --- Human slot ----------------------------------------------------------------------

  /** Put a human performer in the turn order: they take the next turn boundary. */
  queueHumanTurn(name?: string): void {
    const clean = name ? sanitizeVoteText(name).slice(0, 32) : ''
    if (clean) this.humanName = clean
    this.humanQueued = true
    this.emit()
  }

  /** Withdraw a queued (not yet started) human turn, or pass the mic back while awaiting. */
  cancelHumanTurn(): void {
    this.humanQueued = false
    this.settleWaiter(null)
    this.emit()
  }

  isHumanQueued(): boolean {
    return this.humanQueued
  }

  isAwaitingHuman(): boolean {
    return this.waiter !== null
  }

  getHumanName(): string {
    return this.humanName
  }

  /**
   * Wait for the queued human's line. Resolves with the line, or null on timeout, pass,
   * scene stop (`signal`) or `endScene()`. Clears the queued flag up front so a single "my turn"
   * press is exactly one turn. Resolves null immediately when nobody is queued.
   */
  awaitHumanLine(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string | null> {
    if (!this.humanQueued) return Promise.resolve(null)
    if (options.signal?.aborted) return Promise.resolve(null)
    this.humanQueued = false
    this.settleWaiter(null)
    const ms = options.timeoutMs ?? this.humanTimeoutMs
    return new Promise<string | null>((resolve) => {
      const timer = this.setTimer(() => this.settleWaiter(null), ms)
      this.waiter = { resolve, timer, deadline: Date.now() + ms }
      options.signal?.addEventListener('abort', () => this.settleWaiter(null), { once: true })
      this.emit()
    })
  }

  /** Deliver the human's line. Returns false (line ignored) when nobody is awaiting one. */
  submitHumanLine(text: string): boolean {
    if (!this.waiter) return false
    // Angle brackets dropped: the line is echoed into the (HTML) chat log and into a prompt.
    const line = text.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_HUMAN_LINE)
    if (!line) return false
    this.settleWaiter(line)
    return true
  }

  private settleWaiter(line: string | null): void {
    const w = this.waiter
    if (!w) return
    this.waiter = null
    this.clearTimer(w.timer)
    w.resolve(line)
    this.emit()
  }

  // --- Scene lifecycle -----------------------------------------------------------------

  /** A scene ended: release a waiting human turn and drop per-turn / per-scene state. Votes stay. */
  endScene(): void {
    this.settleWaiter(null)
    this.inFlight = null
    this.standingGenre = null
    this.humanQueued = false
    this.emit()
  }

  snapshot(): PartySnapshot {
    return {
      ballots: this.box.list(),
      standingGenre: this.standingGenre,
      humanQueued: this.humanQueued || this.waiter !== null,
      humanName: this.humanName,
    }
  }

  restore(s: PartySnapshot): void {
    this.settleWaiter(null)
    this.box.load(s.ballots.filter((b) => isPartyVoteKind(b.kind)))
    this.inFlight = null
    this.standingGenre = s.standingGenre ? sanitizeVoteText(s.standingGenre) || null : null
    this.humanQueued = !!s.humanQueued
    this.humanName = sanitizeVoteText(s.humanName ?? '').slice(0, 32) || DEFAULT_HUMAN_NAME
    this.emit()
  }

  // --- UI ------------------------------------------------------------------------------

  getState(): PartyStateView {
    return {
      ballots: this.box.list(),
      tallies: {
        topic: this.box.tally('topic'),
        next_speaker: this.box.tally('next_speaker'),
        roast_target: this.box.tally('roast_target'),
        genre: this.box.tally('genre'),
      },
      inFlight: this.inFlight,
      standingGenre: this.standingGenre,
      humanQueued: this.humanQueued,
      awaitingHuman: this.waiter !== null,
      humanName: this.humanName,
      humanDeadline: this.waiter?.deadline ?? null,
    }
  }

  subscribe(fn: (state: PartyStateView) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private emit(): void {
    if (this.listeners.size === 0) return
    const state = this.getState()
    for (const fn of this.listeners) {
      try {
        fn(state)
      } catch (e) {
        console.warn('[Party] listener failed:', e)
      }
    }
  }

  dispose(): void {
    this.settleWaiter(null)
    this.listeners.clear()
    this.sinks = {}
  }
}
