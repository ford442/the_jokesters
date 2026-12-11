/**
 * Live-session snapshot (#307): an *in-progress* scene, exported mid-show and resumable.
 *
 * The file is an ordinary `.jokesters.json` episode (so the existing Import → TTS replay path
 * reads it unchanged) with one additive field, `sceneState.live`, versioned independently
 * like `sceneState.sceneArc` / `sceneState.production`:
 *
 *   sceneState.live = {
 *     version, savedAt, mode, title, description, chaosLevel, seed?,
 *     history,      // exact conversation (user prompts + agent lines), for a faithful resume
 *     agentIndex,   // whose turn is next in the rotation
 *     party,        // pending votes, standing genre, queued human turn
 *   }
 *
 * Resuming restores the conversation, rotation, scene arc, production card and pending votes;
 * the mode's loop itself restarts from its top with that state (mode loops are plain async
 * functions — there is no generic way to re-enter one mid-iteration).
 */
import type { JokestersEpisode, EpisodeSceneArcSnapshot } from '../episode'
import type { Message } from '../types/chat'
import type { SceneArcState, SceneBeat } from '../Director/sceneArc'
import { parseProductionSnapshot } from '../Director/productionCard'
import type { ProductionCard } from '../Director/productionCard'
import { isPartyVoteKind, sanitizeVoteText } from './partyVotes'
import type { PartyBallot } from './partyVotes'
import type { PartySnapshot } from './PartySession'
import { DEFAULT_HUMAN_NAME } from './PartySession'

export const LIVE_SESSION_SCHEMA_VERSION = 1 as const

/** Mode id of the classic improv quick-start loop (not a Director registry mode). */
export const CLASSIC_IMPROV_MODE = 'improv'

/** Import limits — a snapshot is user-supplied JSON. */
export const MAX_LIVE_HISTORY = 400
export const MAX_LIVE_MESSAGE_CHARS = 8000

export interface LiveSessionMessage {
  role: 'user' | 'assistant'
  content: string
  engineContent?: string
  guestId?: string
}

export interface LiveSessionState {
  version: typeof LIVE_SESSION_SCHEMA_VERSION
  savedAt: string
  mode: string
  title: string
  description: string
  chaosLevel: number
  seed?: number
  history: LiveSessionMessage[]
  agentIndex: number
  party: PartySnapshot
}

/** Everything a scene loop needs to pick up where the snapshot left off. */
export interface LiveSessionResume {
  live: LiveSessionState
  history: Message[]
  agentIndex: number
  sceneArc: SceneArcState | null
  production: ProductionCard | null
}

export function toLiveMessages(history: readonly Message[]): LiveSessionMessage[] {
  return history
    .filter((m): m is Message & { role: 'user' | 'assistant' } => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.engineContent && m.engineContent !== m.content ? { engineContent: m.engineContent } : {}),
      ...(m.guestId ? { guestId: m.guestId } : {}),
    }))
}

/** Return a copy of `episode` carrying the live-session state. */
export function attachLiveSession(episode: JokestersEpisode, live: Omit<LiveSessionState, 'version' | 'savedAt'> & { savedAt?: string }): JokestersEpisode {
  const state: LiveSessionState = {
    version: LIVE_SESSION_SCHEMA_VERSION,
    savedAt: live.savedAt ?? new Date().toISOString(),
    mode: live.mode,
    title: live.title,
    description: live.description,
    chaosLevel: live.chaosLevel,
    ...(live.seed !== undefined ? { seed: live.seed } : {}),
    history: live.history,
    agentIndex: live.agentIndex,
    party: live.party,
  }
  return { ...episode, sceneState: { ...(episode.sceneState ?? {}), live: state } }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function parseParty(raw: unknown): PartySnapshot {
  const o = isRecord(raw) ? raw : {}
  const ballots: PartyBallot[] = (Array.isArray(o.ballots) ? o.ballots : [])
    .filter(isRecord)
    .filter((b) => isPartyVoteKind(b.kind) && typeof b.voter === 'string' && typeof b.value === 'string')
    .slice(0, 64)
    .map((b, i) => ({
      voter: (b.voter as string).slice(0, 32),
      kind: b.kind as PartyBallot['kind'],
      value: (b.value as string).slice(0, 80),
      seq: typeof b.seq === 'number' && Number.isFinite(b.seq) ? b.seq : i + 1,
    }))
  const genre = typeof o.standingGenre === 'string' ? sanitizeVoteText(o.standingGenre) : ''
  const name = typeof o.humanName === 'string' ? sanitizeVoteText(o.humanName).slice(0, 32) : ''
  return {
    ballots,
    standingGenre: genre || null,
    humanQueued: o.humanQueued === true,
    humanName: name || DEFAULT_HUMAN_NAME,
  }
}

export type LiveSessionParseError =
  | 'missing'
  | 'bad_version'
  | 'bad_mode'
  | 'bad_history'
  | 'too_large'

/** Strict-but-forgiving parse of `sceneState.live`. */
export function parseLiveSessionState(raw: unknown): { ok: true; live: LiveSessionState } | { ok: false; error: LiveSessionParseError; message: string } {
  if (!isRecord(raw)) return { ok: false, error: 'missing', message: 'This episode has no live-session snapshot (sceneState.live).' }
  if (raw.version !== LIVE_SESSION_SCHEMA_VERSION) {
    return { ok: false, error: 'bad_version', message: `Unsupported live-session version ${String(raw.version)} (this build reads ${LIVE_SESSION_SCHEMA_VERSION}).` }
  }
  if (typeof raw.mode !== 'string' || !raw.mode.trim()) {
    return { ok: false, error: 'bad_mode', message: 'Live session is missing its mode id.' }
  }
  if (!Array.isArray(raw.history)) return { ok: false, error: 'bad_history', message: 'Live session history must be an array.' }
  if (raw.history.length > MAX_LIVE_HISTORY) {
    return { ok: false, error: 'too_large', message: `Live session history is too long (${raw.history.length} > ${MAX_LIVE_HISTORY} messages).` }
  }
  const history: LiveSessionMessage[] = []
  for (const m of raw.history) {
    if (!isRecord(m) || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') {
      return { ok: false, error: 'bad_history', message: 'Each live-session message needs role user|assistant and string content.' }
    }
    if (m.content.length > MAX_LIVE_MESSAGE_CHARS) {
      return { ok: false, error: 'too_large', message: 'A live-session message is too long.' }
    }
    history.push({
      role: m.role,
      content: m.content,
      ...(typeof m.engineContent === 'string' && m.engineContent.length <= MAX_LIVE_MESSAGE_CHARS ? { engineContent: m.engineContent } : {}),
      ...(typeof m.guestId === 'string' && m.guestId ? { guestId: m.guestId } : {}),
    })
  }
  const agentIndex = typeof raw.agentIndex === 'number' && Number.isInteger(raw.agentIndex) && raw.agentIndex >= 0 ? raw.agentIndex : 0
  const chaos = typeof raw.chaosLevel === 'number' && Number.isFinite(raw.chaosLevel) ? Math.min(100, Math.max(0, raw.chaosLevel)) : 30
  return {
    ok: true,
    live: {
      version: LIVE_SESSION_SCHEMA_VERSION,
      savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : '',
      mode: raw.mode.trim(),
      title: typeof raw.title === 'string' ? raw.title.slice(0, 200) : '',
      description: typeof raw.description === 'string' ? raw.description.slice(0, 2000) : '',
      chaosLevel: chaos,
      ...(typeof raw.seed === 'number' && Number.isFinite(raw.seed) ? { seed: raw.seed } : {}),
      history,
      agentIndex,
      party: parseParty(raw.party),
    },
  }
}

function parseSceneArc(raw: unknown): SceneArcState | null {
  if (!isRecord(raw) || raw.version !== 1) return null
  const s = raw as unknown as EpisodeSceneArcSnapshot
  if (!['open', 'middle', 'close'].includes(s.act as string) || typeof s.premise !== 'string') return null
  const beats: SceneBeat[] = (Array.isArray(s.beats) ? s.beats : [])
    .filter((b) => isRecord(b) && typeof b.agentId === 'string' && typeof b.summary === 'string')
    .map((b) => ({
      turnIndex: typeof b.turnIndex === 'number' ? b.turnIndex : 0,
      agentId: b.agentId,
      summary: b.summary,
      themes: Array.isArray(b.themes) ? b.themes.filter((t): t is string => typeof t === 'string') : [],
    }))
  return {
    premise: s.premise,
    act: s.act,
    turnCount: typeof s.turnCount === 'number' ? s.turnCount : 0,
    estimatedTurns: typeof s.estimatedTurns === 'number' ? s.estimatedTurns : null,
    runningGags: Array.isArray(s.runningGags) ? s.runningGags.filter((g): g is string => typeof g === 'string') : [],
    beats,
  }
}

/**
 * Read a resumable live session out of an imported episode. Fails (with a user-facing message)
 * when the episode is a plain post-scene transcript.
 */
export function readLiveSession(episode: JokestersEpisode): { ok: true; resume: LiveSessionResume } | { ok: false; message: string } {
  const parsed = parseLiveSessionState(episode.sceneState?.live)
  if (!parsed.ok) return { ok: false, message: parsed.message }
  const { live } = parsed
  const productionSnap = parseProductionSnapshot(episode.sceneState?.production)
  let production: ProductionCard | null = null
  if (productionSnap) {
    const { version: _version, ...card } = productionSnap
    production = card
  }
  return {
    ok: true,
    resume: {
      live,
      history: live.history.map((m) => ({ ...m })),
      agentIndex: live.agentIndex,
      sceneArc: parseSceneArc(episode.sceneState?.sceneArc),
      production,
    },
  }
}

export function isLiveSessionEpisode(episode: JokestersEpisode | null | undefined): boolean {
  return !!episode && isRecord(episode.sceneState?.live)
}

export function liveSessionFilename(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'scene'
  return `${slug}-${new Date().toISOString().replace(/[:.]/g, '-')}.live.jokesters.json`
}
