import { describe, expect, it, vi } from 'vitest'
import {
  BallotBox,
  MAX_VOTE_TEXT,
  ROAST_THE_AUDIENCE,
  compileHumanReplyInstruction,
  compilePartyInstruction,
  describeDirective,
  sanitizeVoteText,
  tallyBallots,
} from '../../src/party/partyVotes'
import { DEFAULT_HUMAN_NAME, PartySession } from '../../src/party/PartySession'

const ROSTER = ['comedian', 'philosopher', 'scientist']
const nameOf = (id: string) => ({ comedian: 'The Comedian', philosopher: 'The Philosopher', scientist: 'The Scientist' } as Record<string, string>)[id] ?? id

describe('sanitizeVoteText', () => {
  it('strips stage tokens, stop markers, brackets and control characters', () => {
    expect(sanitizeVoteText('pickles [prop:mug] ### SFX:explosion PROP:hat (yes)\n"quoted"')).toBe('pickles yes quoted')
  })

  it('clamps to MAX_VOTE_TEXT and returns empty for structure-only input', () => {
    expect(sanitizeVoteText('x'.repeat(500))).toHaveLength(MAX_VOTE_TEXT)
    expect(sanitizeVoteText('[] ### ()')).toBe('')
  })
})

describe('tallyBallots', () => {
  it('picks the plurality winner', () => {
    const t = tallyBallots([
      { voter: 'A', kind: 'topic', value: 'pickles', seq: 1 },
      { voter: 'B', kind: 'topic', value: 'tax', seq: 2 },
      { voter: 'C', kind: 'topic', value: 'tax', seq: 3 },
    ])
    expect(t.winner).toBe('tax')
    expect(t.counts).toEqual([{ value: 'tax', votes: 2 }, { value: 'pickles', votes: 1 }])
  })

  it('breaks a tie toward the value voted for first', () => {
    const t = tallyBallots([
      { voter: 'B', kind: 'topic', value: 'tax', seq: 5 },
      { voter: 'A', kind: 'topic', value: 'pickles', seq: 2 },
    ])
    expect(t.winner).toBe('pickles')
  })

  it('has no winner with no ballots', () => {
    expect(tallyBallots([]).winner).toBeNull()
  })
})

describe('BallotBox', () => {
  it('holds one ballot per voter and kind; re-voting changes it, same value withdraws it', () => {
    const box = new BallotBox()
    expect(box.cast('A', 'roast_target', 'comedian')).toBe('cast')
    expect(box.cast('A', 'roast_target', 'scientist')).toBe('changed')
    expect(box.list('roast_target')).toHaveLength(1)
    expect(box.tally('roast_target').winner).toBe('scientist')
    expect(box.cast('A', 'roast_target', 'scientist')).toBe('withdrawn')
    expect(box.has('roast_target')).toBe(false)
  })

  it('rejects empty values and sanitizes free text', () => {
    const box = new BallotBox()
    expect(box.cast('A', 'topic', '   ### ')).toBe('rejected')
    expect(box.cast('A', 'topic', 'tax [sfx:boo] season')).toBe('cast')
    expect(box.list('topic')[0].value).toBe('tax season')
  })

  it('take() returns the winner and clears only that kind', () => {
    const box = new BallotBox()
    box.cast('A', 'topic', 'pickles')
    box.cast('B', 'next_speaker', 'scientist')
    expect(box.take('topic')).toBe('pickles')
    expect(box.has('topic')).toBe(false)
    expect(box.has('next_speaker')).toBe(true)
  })
})

describe('compilePartyInstruction', () => {
  it('compiles topic + roast, naming the target', () => {
    const text = compilePartyInstruction({ topic: 'pickles', roastTargetId: 'scientist' }, nameOf, 'comedian')!
    expect(text).toContain('"pickles"')
    expect(text).toContain('roast The Scientist')
  })

  it('turns a roast of the speaker into self-deprecation and supports roasting the audience', () => {
    expect(compilePartyInstruction({ roastTargetId: 'comedian' }, nameOf, 'comedian')).toContain('Roast yourself')
    expect(compilePartyInstruction({ roastTargetId: ROAST_THE_AUDIENCE }, nameOf, 'comedian')).toContain('roast them')
  })

  it('only includes the genre when asked (Director modes carry it on the production card)', () => {
    expect(compilePartyInstruction({ genre: 'film noir' }, nameOf, 'comedian')).toBeNull()
    expect(compilePartyInstruction({ genre: 'film noir' }, nameOf, 'comedian', { includeGenre: true })).toContain('film noir')
  })

  it('adds nothing for a next-speaker-only directive', () => {
    expect(compilePartyInstruction({ nextSpeakerId: 'scientist' }, nameOf, 'scientist')).toBeNull()
  })

  it('describes a directive for the chat log', () => {
    expect(describeDirective({ topic: 'tax', roastTargetId: ROAST_THE_AUDIENCE, nextSpeakerId: 'scientist' }, nameOf))
      .toBe('🗳️ Audience vote → topic "tax" · roast the audience · next: The Scientist')
    expect(compileHumanReplyInstruction('Sam')).toContain('Sam')
  })
})

describe('PartySession', () => {
  it('beginTurn is idempotent within a turn; votes cast mid-turn wait for the next one', () => {
    const onApplied = vi.fn()
    const party = new PartySession()
    party.setSinks({ onApplied })
    party.castVote('A', 'topic', 'pickles')

    const first = party.beginTurn(ROSTER)
    expect(first).toEqual({ directive: { topic: 'pickles' }, fresh: true })
    // Same turn, second compile (e.g. retry) — same directive, not re-announced.
    expect(party.beginTurn(ROSTER)).toEqual({ directive: { topic: 'pickles' }, fresh: false })
    expect(onApplied).toHaveBeenCalledTimes(1)

    party.castVote('B', 'topic', 'tax')
    expect(party.beginTurn(ROSTER)?.directive.topic).toBe('pickles')
    party.endTurn()

    expect(party.beginTurn(ROSTER)).toEqual({ directive: { topic: 'tax' }, fresh: true })
    party.endTurn()
    expect(party.beginTurn(ROSTER)).toBeNull()
  })

  it('two voters: plurality wins and a split vote goes to the first-cast value', () => {
    const party = new PartySession()
    party.castVote('A', 'roast_target', 'philosopher')
    party.castVote('B', 'roast_target', 'scientist')
    expect(party.beginTurn(ROSTER)?.directive.roastTargetId).toBe('philosopher')
  })

  it('drops roast / speaker votes for agents no longer on the roster', () => {
    const party = new PartySession()
    party.castVote('A', 'roast_target', 'robot')
    party.castVote('A', 'next_speaker', 'robot')
    expect(party.beginTurn(ROSTER)).toBeNull()
    expect(party.takeSpeakerVote(ROSTER)).toBeNull()
    expect(party.hasPendingTurnChange()).toBe(false)
  })

  it('takeSpeakerVote consumes next_speaker ballots without touching steering votes', () => {
    const party = new PartySession()
    party.castVote('A', 'next_speaker', 'scientist')
    party.castVote('A', 'topic', 'pickles')
    expect(party.takeSpeakerVote(ROSTER)).toBe('scientist')
    expect(party.takeSpeakerVote(ROSTER)).toBeNull()
    expect(party.hasPendingVotes()).toBe(true)
  })

  it('a genre vote becomes the standing genre until the scene ends', () => {
    const party = new PartySession()
    party.castVote('A', 'genre', 'film noir')
    party.beginTurn(ROSTER)
    party.endTurn()
    expect(party.getStandingGenre()).toBe('film noir')
    party.endScene()
    expect(party.getStandingGenre()).toBeNull()
  })

  describe('human slot', () => {
    it('awaitHumanLine resolves with the submitted line and consumes the queued turn', async () => {
      const party = new PartySession()
      party.queueHumanTurn('Sam')
      expect(party.hasPendingTurnChange()).toBe(true)
      const pending = party.awaitHumanLine()
      expect(party.isHumanQueued()).toBe(false)
      expect(party.isAwaitingHuman()).toBe(true)
      expect(party.submitHumanLine('  Hello <b>there</b>\n ')).toBe(true)
      await expect(pending).resolves.toBe('Hello b there /b')
      expect(party.isAwaitingHuman()).toBe(false)
      expect(party.getHumanName()).toBe('Sam')
    })

    it('resolves null on timeout so the show never stalls', async () => {
      let fire: (() => void) | null = null
      const party = new PartySession({ setTimer: (fn) => { fire = fn; return 1 }, clearTimer: () => {} })
      party.queueHumanTurn()
      const pending = party.awaitHumanLine()
      fire!()
      await expect(pending).resolves.toBeNull()
      expect(party.getHumanName()).toBe(DEFAULT_HUMAN_NAME)
    })

    it('resolves null on pass, scene abort and endScene; ignores lines nobody awaits', async () => {
      const party = new PartySession()
      expect(party.submitHumanLine('nobody asked')).toBe(false)
      await expect(party.awaitHumanLine()).resolves.toBeNull() // nobody queued

      party.queueHumanTurn()
      const passed = party.awaitHumanLine()
      party.cancelHumanTurn()
      await expect(passed).resolves.toBeNull()

      const controller = new AbortController()
      party.queueHumanTurn()
      const aborted = party.awaitHumanLine({ signal: controller.signal })
      controller.abort()
      await expect(aborted).resolves.toBeNull()

      party.queueHumanTurn()
      const ended = party.awaitHumanLine()
      party.endScene()
      await expect(ended).resolves.toBeNull()
    })
  })

  it('snapshot → restore keeps pending ballots, genre and the queued human', () => {
    const a = new PartySession()
    a.castVote('A', 'topic', 'pickles')
    a.castVote('B', 'next_speaker', 'scientist')
    a.queueHumanTurn('Sam')
    const snap = JSON.parse(JSON.stringify(a.snapshot()))

    const b = new PartySession()
    b.restore(snap)
    expect(b.getState().ballots.map((x) => [x.voter, x.kind, x.value])).toEqual([
      ['A', 'topic', 'pickles'],
      ['B', 'next_speaker', 'scientist'],
    ])
    expect(b.isHumanQueued()).toBe(true)
    expect(b.getHumanName()).toBe('Sam')
    // New votes after a restore sort after the restored ones.
    b.castVote('C', 'topic', 'tax')
    expect(b.getState().ballots.at(-1)?.value).toBe('tax')
  })

  it('notifies subscribers on change and stops after unsubscribe', () => {
    const party = new PartySession()
    const fn = vi.fn()
    const off = party.subscribe(fn)
    party.castVote('A', 'topic', 'pickles')
    expect(fn).toHaveBeenCalled()
    off()
    fn.mockClear()
    party.castVote('B', 'topic', 'tax')
    expect(fn).not.toHaveBeenCalled()
  })
})
