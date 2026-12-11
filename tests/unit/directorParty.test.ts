import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModeContext, ModeLoop } from '../../src/Director/modes/ModeContext'
import type { ModeCatalogEntry } from '../../src/Director/modes/registry'

const testModeDef: ModeCatalogEntry = {
  id: 'test-mode',
  title: 'Test Mode',
  category: 'improv',
  description: 'Director party-mode test double',
}

let testModeLoop: ModeLoop = async () => {}

vi.mock('../../src/Director/modes/registry', () => ({
  getMode: vi.fn(() => testModeDef),
  loadModeLoop: vi.fn(async () => testModeLoop),
}))

import { Director } from '../../src/Director/Director'
import type { DirectorCallbacks, Scenario } from '../../src/Director/Director'
import { GroupChatManager } from '../../src/GroupChatManager'
import { MockLLMEngine } from '../../src/llm/MockLLMEngine'
import { castAgents as agents } from '../../src/cast/defaultCast'
import { parseAndValidateEpisode } from '../../src/episode'
import type { JokestersEpisode } from '../../src/episode'
import { PartySession } from '../../src/party/PartySession'
import { readLiveSession, parseLiveSessionState, LIVE_SESSION_SCHEMA_VERSION, MAX_LIVE_HISTORY } from '../../src/party/liveSession'
import { chatForAgentWithComedy } from '../../src/comedy/comedyModeHelpers'

async function makeManager() {
  const manager = new GroupChatManager(agents.map((a) => ({ ...a })))
  manager.setPromptLayout('per-speaker')
  const engine = new MockLLMEngine('mock', 'Mock')
  await engine.initialize({ id: 'mock-model', name: 'Mock', vram_required_MB: 0, context_window_size: 4096 })
  engine.queueResponses(...Array.from({ length: 20 }, (_, i) => `Line number ${i + 1} is funny.`))
  manager.attachSessionForTests(engine, 'mock')
  return { manager, engine }
}

function makeCallbacks(onSpeak: DirectorCallbacks['onSpeak'] = async () => {}) {
  const messages: Array<{ sender: string; message: string }> = []
  const callbacks: DirectorCallbacks = {
    onMessage: (sender, message) => { messages.push({ sender, message }) },
    onSpeak,
    onTurnStart: async () => {},
    onTurnEnd: async () => {},
    onError: (e) => { throw e },
    onSceneStop: vi.fn(),
    getSeed: () => undefined,
  }
  return { callbacks, messages }
}

const scenario: Scenario = { type: 'test-mode', title: 'Breakfast', description: 'A breakfast scene', config: { chaosLevel: 0 } }

const speakerOf = (system: string) => agents.find((a) => system.startsWith(a.systemPrompt))?.id
const systemOf = (call: { messages: { role: string; content: unknown }[] }) =>
  call.messages.find((m) => m.role === 'system')?.content as string
const lastUserOf = (call: { messages: { role: string; content: unknown }[] }) =>
  [...call.messages].reverse().find((m) => m.role === 'user')?.content as string

describe('Director party mode (#307)', () => {
  beforeEach(() => {
    ;(globalThis as { document?: unknown }).document = { getElementById: () => null }
  })
  afterEach(() => {
    delete (globalThis as { document?: unknown }).document
    vi.restoreAllMocks()
  })

  it('steers within one turn: voted speaker takes the floor and topic/roast land in that turn only', async () => {
    const { manager, engine } = await makeManager()
    const party = new PartySession()
    const applied = vi.fn()
    party.setSinks({ onApplied: applied })
    let turn = 0
    // Voter B votes mid-turn 1: that vote must wait for turn 2, not be swallowed by turn 1.
    const { callbacks } = makeCallbacks(async () => {
      if (turn === 1) party.castVote('B', 'topic', 'tax season')
    })
    const director = new Director(manager, callbacks)
    director.setPartySession(party)

    party.castVote('A', 'next_speaker', 'scientist')
    party.castVote('A', 'roast_target', 'philosopher')
    party.castVote('B', 'roast_target', 'philosopher')
    party.castVote('A', 'topic', 'pickles')

    testModeLoop = async (_s, ctx) => {
      for (turn = 1; turn <= 3 && ctx.isRunning(); turn++) await ctx.processTurn('(Reply naturally to the last thing said)')
    }
    await director.playScenario(scenario)

    const calls = engine.chatCalls
    expect(calls).toHaveLength(3)
    // Turn 1: rotation would give the comedian; the audience picked the scientist.
    expect(speakerOf(systemOf(calls[0]))).toBe('scientist')
    expect(systemOf(calls[0])).toContain('"pickles"')
    expect(systemOf(calls[0])).toContain('roast The Philosopher')
    // Turn 2: rotation resumes where it was; the mid-turn vote lands now.
    expect(speakerOf(systemOf(calls[1]))).toBe('comedian')
    expect(systemOf(calls[1])).toContain('"tax season"')
    expect(systemOf(calls[1])).not.toContain('pickles')
    // Turn 3: nothing pending, nothing injected.
    expect(systemOf(calls[2])).not.toContain('AUDIENCE VOTE')
    expect(applied).toHaveBeenCalledWith({ nextSpeakerId: 'scientist' })
    expect(applied).toHaveBeenCalledWith({ topic: 'pickles', roastTargetId: 'philosopher' })
    expect(party.hasPendingTurnChange()).toBe(false)
  })

  it('a genre vote writes the production card genre shift (the hook #307 was promised)', async () => {
    const { manager } = await makeManager()
    const party = new PartySession()
    const { callbacks, messages } = makeCallbacks()
    const director = new Director(manager, callbacks)
    director.setPartySession(party)
    let genre: string | undefined
    testModeLoop = async (_s, ctx) => {
      await ctx.processTurn('(go)')
      party.castVote('A', 'genre', 'film noir')
      await ctx.processTurn('(go)')
      genre = director.getProductionCard()?.genreShift?.genre
    }
    await director.playScenario(scenario)
    expect(genre).toBe('film noir')
    expect(messages.some((m) => m.message.includes('GENRE SHIFT: film noir'))).toBe(true)
  })

  it('human slot: the queued human speaks first, their line enters history, the next agent answers them', async () => {
    const { manager, engine } = await makeManager()
    const party = new PartySession()
    const { callbacks, messages } = makeCallbacks()
    const director = new Director(manager, callbacks)
    director.setPartySession(party)
    // The second person types into the chat box: Director routes it to the waiting slot.
    party.subscribe((s) => { if (s.awaitingHuman) queueMicrotask(() => director.handleUserMessage('Who ate my pancakes?')) })

    testModeLoop = async (_s, ctx) => {
      await ctx.processTurn('(go)')
      party.queueHumanTurn('Sam')
      await ctx.processTurn('(go)')
    }
    await director.playScenario(scenario)

    expect(messages).toContainEqual({ sender: 'Sam', message: 'Who ate my pancakes?' })
    const userLines = manager.getHistory().filter((m) => m.role === 'user').map((m) => m.content)
    expect(userLines.some((c) => c.startsWith('Sam: "Who ate my pancakes?"'))).toBe(true)
    expect(systemOf(engine.chatCalls[1])).toContain('human performer, Sam')
    expect(party.isHumanQueued()).toBe(false)
  })

  it('human slot timeout passes the mic back without dead air', async () => {
    const { manager, engine } = await makeManager()
    const party = new PartySession({ setTimer: (fn) => { queueMicrotask(fn); return 0 }, clearTimer: () => {} })
    const { callbacks, messages } = makeCallbacks()
    const director = new Director(manager, callbacks)
    director.setPartySession(party)
    testModeLoop = async (_s, ctx) => {
      party.queueHumanTurn('Sam')
      await ctx.processTurn('(go)')
    }
    await director.playScenario(scenario)
    expect(messages.some((m) => m.message.includes('mic goes back'))).toBe(true)
    expect(engine.chatCalls).toHaveLength(1)
    expect(systemOf(engine.chatCalls[0])).not.toContain('human performer')
  })

  it('stopping the scene releases a human mid-"your turn"', async () => {
    const { manager, engine } = await makeManager()
    const party = new PartySession()
    const { callbacks } = makeCallbacks()
    const director = new Director(manager, callbacks)
    director.setPartySession(party)
    party.subscribe((s) => { if (s.awaitingHuman) queueMicrotask(() => director.stopScene()) })
    testModeLoop = async (_s, ctx) => {
      party.queueHumanTurn()
      await ctx.processTurn('(go)')
    }
    await director.playScenario(scenario)
    expect(engine.chatCalls).toHaveLength(0)
    expect(party.isAwaitingHuman()).toBe(false)
  })

  it('chatForAgentWithComedy modes: the human line prefixes the mode prompt; the mode keeps its speaker', async () => {
    const { manager, engine } = await makeManager()
    const party = new PartySession()
    const { callbacks } = makeCallbacks()
    const director = new Director(manager, callbacks)
    director.setPartySession(party)
    party.subscribe((s) => { if (s.awaitingHuman) queueMicrotask(() => party.submitHumanLine('Objection!')) })
    testModeLoop = async (_s, ctx: ModeContext) => {
      party.queueHumanTurn('Sam')
      await chatForAgentWithComedy(ctx, 'philosopher', 'Judge, rule on this.', async () => {})
    }
    await director.playScenario(scenario)
    expect(speakerOf(systemOf(engine.chatCalls[0]))).toBe('philosopher')
    expect(lastUserOf(engine.chatCalls[0])).toContain('Sam: "Objection!"')
    expect(lastUserOf(engine.chatCalls[0])).toContain('Judge, rule on this.')
    expect(systemOf(engine.chatCalls[0])).toContain('human performer, Sam')
  })

  it('live session: snapshot mid-scene → JSON → resume continues the conversation, card and votes', async () => {
    const first = await makeManager()
    const party = new PartySession()
    const { callbacks } = makeCallbacks()
    const director = new Director(first.manager, callbacks)
    director.setPartySession(party)
    let snapshot: JokestersEpisode | null = null
    testModeLoop = async (_s, ctx) => {
      ctx.production!.setTurnBudget(12)
      for (let i = 0; i < 3; i++) await ctx.processTurn('(go)')
      party.castVote('A', 'roast_target', 'comedian')
      party.queueHumanTurn('Sam')
      snapshot = director.captureLiveSession()
    }
    await director.playScenario(scenario)
    expect(director.captureLiveSession()).toBeNull() // not running any more

    const json = JSON.stringify(snapshot)
    // Still a valid plain episode: the existing Import → TTS replay path reads it unchanged.
    const parsed = parseAndValidateEpisode(json)
    expect(parsed.ok).toBe(true)
    expect(parsed.episode!.turns.length).toBeGreaterThan(0)
    const read = readLiveSession(parsed.episode!)
    expect(read.ok).toBe(true)
    if (!read.ok) return
    expect(read.resume.live).toMatchObject({ version: LIVE_SESSION_SCHEMA_VERSION, mode: 'test-mode', title: 'Breakfast', agentIndex: 3 })
    expect(read.resume.production?.turnCount).toBe(3)

    const second = await makeManager()
    const party2 = new PartySession()
    const { callbacks: callbacks2, messages: messages2 } = makeCallbacks()
    const director2 = new Director(second.manager, callbacks2)
    director2.setPartySession(party2)
    let historyAtStart = -1
    let turnCountAtStart = -1
    let humanQueuedAtStart = false
    let agentIndexAtStart = -1
    testModeLoop = async () => {
      agentIndexAtStart = second.manager.getAgentIndex()
      historyAtStart = second.manager.getHistoryLength()
      turnCountAtStart = director2.getProductionCard()?.turnCount ?? -1
      humanQueuedAtStart = party2.isHumanQueued()
    }
    await director2.playScenario(scenario, { resume: read.resume })
    expect(historyAtStart).toBe(first.manager.getHistoryLength())
    expect(turnCountAtStart).toBe(3)
    expect(agentIndexAtStart).toBe(3)
    expect(humanQueuedAtStart).toBe(true)
    expect(party2.getState().ballots).toMatchObject([{ voter: 'A', kind: 'roast_target', value: 'comedian' }])
    expect(messages2.some((m) => m.message.startsWith('⏯️ Resumed mid-scene'))).toBe(true)
  })
})

describe('live-session parsing', () => {
  it('rejects plain episodes, unknown versions and oversized history with a message', () => {
    expect(parseLiveSessionState(undefined)).toMatchObject({ ok: false, error: 'missing' })
    expect(parseLiveSessionState({ version: 99, mode: 'x', history: [] })).toMatchObject({ ok: false, error: 'bad_version' })
    expect(parseLiveSessionState({ version: 1, mode: '', history: [] })).toMatchObject({ ok: false, error: 'bad_mode' })
    expect(parseLiveSessionState({ version: 1, mode: 'x', history: [{ role: 'system', content: 'x' }] })).toMatchObject({ ok: false, error: 'bad_history' })
    const big = Array.from({ length: MAX_LIVE_HISTORY + 1 }, () => ({ role: 'user', content: 'x' }))
    expect(parseLiveSessionState({ version: 1, mode: 'x', history: big })).toMatchObject({ ok: false, error: 'too_large' })
  })

  it('clamps and sanitizes the forgiving fields', () => {
    const r = parseLiveSessionState({
      version: 1,
      mode: ' improv ',
      history: [{ role: 'user', content: 'hi' }],
      agentIndex: -3,
      chaosLevel: 900,
      party: { ballots: [{ voter: 'A', kind: 'nope', value: 'x' }, { voter: 'A', kind: 'topic', value: 'tax', seq: 4 }], standingGenre: '[noir]', humanName: '<b>' },
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.live.mode).toBe('improv')
    expect(r.live.agentIndex).toBe(0)
    expect(r.live.chaosLevel).toBe(100)
    expect(r.live.party.ballots).toEqual([{ voter: 'A', kind: 'topic', value: 'tax', seq: 4 }])
    expect(r.live.party.standingGenre).toBe('noir')
    expect(r.live.party.humanName).toBe('b')
  })
})

describe('GroupChatManager.prerenderTurns abort', () => {
  it('generates nothing once the batch signal is aborted', async () => {
    const { manager, engine } = await makeManager()
    const controller = new AbortController()
    controller.abort()
    const turns = await manager.prerenderTurns('(go)', 3, { signal: controller.signal })
    expect(turns).toEqual([])
    expect(engine.chatCalls).toHaveLength(0)
  })
})
