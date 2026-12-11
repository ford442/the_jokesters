/**
 * Party mode panel (#307): on-screen audience votes, the human "my turn" slot, and live-session
 * snapshot save/resume. One screen, no server — two people share it, switching "Voting as".
 *
 * DOM is built with `h()` (text nodes only — agent names and voted topics are user-controlled).
 */
import { h, setChildren } from '../ui/dashboard/dom'
import type { Agent } from '../GroupChatManager'
import type { Scope } from '../utils/lifecycle'
import type { PartySession, PartyStateView } from '../party/PartySession'
import { ROAST_THE_AUDIENCE, type PartyVoteKind } from '../party/partyVotes'
import { readLiveSession, liveSessionFilename, type LiveSessionResume } from '../party/liveSession'
import { downloadTextFile, parseAndValidateEpisode } from '../episode'
import type { JokestersEpisode } from '../episode'

export const PARTY_VOTERS = ['A', 'B'] as const

export const PARTY_TOPIC_CHIPS = ['pickles', 'a haunted printer', 'tax season', 'first dates', 'space tourism', 'the office fridge'] as const

export const PARTY_GENRE_CHIPS = ['film noir', 'telenovela', 'nature documentary', 'horror movie', 'Broadway musical', 'western'] as const

export interface PartyPanelDeps {
  root: HTMLElement
  party: PartySession
  scope: Scope
  getAgents: () => Agent[]
  isSceneRunning: () => boolean
  captureLiveSession: () => JokestersEpisode | null
  resumeLiveSession: (resume: LiveSessionResume) => Promise<void>
  notify: (text: string, color?: string) => void
}

const BTN = 'episode-btn party-btn'

/** Pure: "pickles (2)" label for a vote button. */
export function voteLabel(label: string, votes: number): string {
  return votes > 0 ? `${label} (${votes})` : label
}

/** Pure: seconds left on the human's turn, clamped at 0. */
export function secondsLeft(deadline: number | null, now: number): number | null {
  return deadline === null ? null : Math.max(0, Math.ceil((deadline - now) / 1000))
}

export function wirePartyPanel(deps: PartyPanelDeps): { render: () => void } {
  const { root, party, scope } = deps
  let voter: (typeof PARTY_VOTERS)[number] = 'A'

  const votersRow = h('div', { className: 'party-row' })
  const speakerRow = h('div', { className: 'party-row' })
  const roastRow = h('div', { className: 'party-row' })
  const topicRow = h('div', { className: 'party-row' })
  const genreRow = h('div', { className: 'party-row' })
  const statusLine = h('div', { className: 'party-status' })

  const topicInput = h('input', { type: 'text', className: 'party-input' })
  topicInput.placeholder = 'Your own topic…'
  topicInput.maxLength = 80
  topicInput.setAttribute('aria-label', 'Vote for your own topic')
  const topicBtn = h('button', { type: 'button', className: BTN }, '🗳️ Vote topic')

  const humanName = h('input', { type: 'text', className: 'party-input' })
  humanName.placeholder = 'Your stage name'
  humanName.maxLength = 32
  humanName.setAttribute('aria-label', 'Your stage name')
  const myTurnBtn = h('button', { type: 'button', className: `${BTN} episode-btn-primary` }, '🎤 My turn')
  const lineInput = h('input', { type: 'text', className: 'party-input' })
  lineInput.placeholder = 'Your line — the cast answers it'
  lineInput.maxLength = 240
  lineInput.setAttribute('aria-label', 'Your line')
  const sayBtn = h('button', { type: 'button', className: `${BTN} episode-btn-primary` }, 'Say it')
  const passBtn = h('button', { type: 'button', className: BTN }, 'Pass')
  const countdown = h('span', { className: 'party-countdown' })
  const humanQueuedRow = h('div', { className: 'party-row' }, humanName, myTurnBtn)
  const humanLineRow = h('div', { className: 'party-row party-your-turn' }, lineInput, sayBtn, passBtn, countdown)

  const saveBtn = h('button', { type: 'button', className: BTN }, '💾 Save live session')
  saveBtn.title = 'Snapshot the scene mid-show (conversation, rotation, votes) as .live.jokesters.json'
  const resumeBtn = h('button', { type: 'button', className: BTN }, '⏯️ Resume session')
  resumeBtn.title = 'Continue a saved live session'
  const resumeInput = h('input', { type: 'file' })
  resumeInput.accept = '.json,application/json'
  resumeInput.style.display = 'none'
  const clearBtn = h('button', { type: 'button', className: `${BTN} episode-btn-ghost` }, 'Clear votes')

  const vote = (kind: PartyVoteKind, value: string) => {
    const result = party.castVote(voter, kind, value)
    if (result === 'rejected') deps.notify('That vote was empty after cleanup — try other words.', '#ff6b6b')
  }

  const countsFor = (state: PartyStateView, kind: PartyVoteKind) =>
    new Map(state.tallies[kind].counts.map((c) => [c.value, c.votes]))

  const myVote = (state: PartyStateView, kind: PartyVoteKind) =>
    state.ballots.find((b) => b.kind === kind && b.voter === voter)?.value

  const voteButton = (state: PartyStateView, kind: PartyVoteKind, value: string, label: string) => {
    const votes = countsFor(state, kind).get(value) ?? 0
    const btn = h('button', { type: 'button', className: BTN }, voteLabel(label, votes))
    if (myVote(state, kind) === value) btn.classList.add('party-btn-mine')
    btn.setAttribute('aria-pressed', String(myVote(state, kind) === value))
    btn.addEventListener('click', () => vote(kind, value))
    return btn
  }

  const label = (text: string) => h('span', { className: 'party-label' }, text)

  let wasAwaiting = false

  const render = () => {
    const state = party.getState()
    const agents = deps.getAgents()

    setChildren(votersRow, label('Voting as'), ...PARTY_VOTERS.map((v) => {
      const btn = h('button', { type: 'button', className: BTN }, `Voter ${v}`)
      if (v === voter) btn.classList.add('party-btn-mine')
      btn.setAttribute('aria-pressed', String(v === voter))
      btn.addEventListener('click', () => { voter = v; render() })
      return btn
    }))
    setChildren(speakerRow, label('Next speaker'), ...agents.map((a) => voteButton(state, 'next_speaker', a.id, a.name)))
    setChildren(
      roastRow,
      label('Roast'),
      ...agents.map((a) => voteButton(state, 'roast_target', a.id, a.name)),
      voteButton(state, 'roast_target', ROAST_THE_AUDIENCE, 'the audience'),
    )
    const customTopics = state.tallies.topic.counts.map((c) => c.value).filter((v) => !(PARTY_TOPIC_CHIPS as readonly string[]).includes(v))
    setChildren(
      topicRow,
      label('Topic'),
      ...[...PARTY_TOPIC_CHIPS, ...customTopics].map((t) => voteButton(state, 'topic', t, t)),
      topicInput,
      topicBtn,
    )
    const customGenres = state.tallies.genre.counts.map((c) => c.value).filter((v) => !(PARTY_GENRE_CHIPS as readonly string[]).includes(v))
    setChildren(genreRow, label('Genre'), ...[...PARTY_GENRE_CHIPS, ...customGenres].map((g) => voteButton(state, 'genre', g, g)))

    const pending = state.ballots.length
    const parts: string[] = []
    if (state.inFlight) parts.push('🎬 Vote landing this turn')
    if (pending) parts.push(`🗳️ ${pending} vote${pending === 1 ? '' : 's'} waiting for the next turn`)
    if (state.standingGenre) parts.push(`🎞️ Genre: ${state.standingGenre}`)
    if (state.humanQueued) parts.push(`🎤 ${state.humanName} is up next`)
    if (!deps.isSceneRunning()) parts.push('Votes apply once a scene is running')
    statusLine.textContent = parts.join(' · ') || 'Tap to vote — votes land on the next turn.'

    humanQueuedRow.style.display = state.awaitingHuman ? 'none' : 'flex'
    humanLineRow.style.display = state.awaitingHuman ? 'flex' : 'none'
    myTurnBtn.textContent = state.humanQueued ? '✋ Cancel my turn' : '🎤 My turn'
    updateCountdown(state)
    saveBtn.disabled = !deps.isSceneRunning()
    // "Your turn" just started: put the cursor where the line goes.
    if (state.awaitingHuman && !wasAwaiting) lineInput.focus()
    wasAwaiting = state.awaitingHuman
  }

  const updateCountdown = (state: PartyStateView = party.getState()) => {
    const left = secondsLeft(state.humanDeadline, Date.now())
    countdown.textContent = left === null ? '' : `${left}s`
  }

  topicBtn.addEventListener('click', () => {
    if (!topicInput.value.trim()) return
    vote('topic', topicInput.value)
    topicInput.value = ''
  })
  topicInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') topicBtn.click() })

  myTurnBtn.addEventListener('click', () => {
    if (party.isHumanQueued()) party.cancelHumanTurn()
    else party.queueHumanTurn(humanName.value)
  })
  const say = () => {
    if (party.submitHumanLine(lineInput.value)) lineInput.value = ''
  }
  sayBtn.addEventListener('click', say)
  lineInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') say() })
  passBtn.addEventListener('click', () => party.cancelHumanTurn())
  clearBtn.addEventListener('click', () => party.clearVotes())

  saveBtn.addEventListener('click', () => {
    const episode = deps.captureLiveSession()
    if (!episode) {
      deps.notify('Nothing to save yet — let the cast say something first.', '#ff6b6b')
      return
    }
    downloadTextFile(liveSessionFilename(episode.sceneState?.title ?? 'scene'), JSON.stringify(episode, null, 2), 'application/json')
    deps.notify(`💾 Live session saved · ${episode.turns.length} turns · resume it with ⏯️`, '#4ecdc4')
  })
  resumeBtn.addEventListener('click', () => resumeInput.click())
  resumeInput.addEventListener('change', () => {
    const file = resumeInput.files?.[0]
    resumeInput.value = ''
    if (!file) return
    void file.text().then((text) => {
      const parsed = parseAndValidateEpisode(text)
      if (!parsed.ok || !parsed.episode) {
        deps.notify(`⚠️ Not a valid episode: ${parsed.errors.map((e) => e.message).join(' ')}`, '#ff6b6b')
        return
      }
      const live = readLiveSession(parsed.episode)
      if (!live.ok) {
        deps.notify(`⚠️ ${live.message} Use 📥 Import for a plain episode replay.`, '#ff6b6b')
        return
      }
      return deps.resumeLiveSession(live.resume)
    }).catch((e: unknown) => deps.notify(`⚠️ Resume failed: ${e instanceof Error ? e.message : String(e)}`, '#ff6b6b'))
  })

  const details = h('details', { className: 'party-panel' })
  details.open = true
  setChildren(
    details,
    h('summary', {}, '🎉 Party mode — audience votes & your turn'),
    votersRow,
    speakerRow,
    roastRow,
    topicRow,
    genreRow,
    humanQueuedRow,
    humanLineRow,
    statusLine,
    h('div', { className: 'party-row' }, saveBtn, resumeBtn, clearBtn, resumeInput),
  )
  setChildren(root, details)

  scope.add(party.subscribe(() => render()))
  // Countdown + save-button state (scene start/stop doesn't go through the party session).
  scope.interval(() => {
    if (party.isAwaitingHuman()) updateCountdown()
    saveBtn.disabled = !deps.isSceneRunning()
  }, 500)
  render()
  return { render }
}
