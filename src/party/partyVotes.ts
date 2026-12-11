/**
 * Party mode (#307) — local audience votes, pure core.
 *
 * Two (or more) people at one screen tap vote buttons; each voter holds one ballot per
 * vote kind (re-tapping replaces it). At a turn boundary the ballots are tallied into a
 * `PartyDirective` that the Director / improv loop turns into a hidden instruction.
 *
 * No DOM, no timers, no network — everything here is unit-testable.
 */

export type PartyVoteKind = 'topic' | 'next_speaker' | 'roast_target' | 'genre'

export const PARTY_VOTE_KINDS: readonly PartyVoteKind[] = ['topic', 'next_speaker', 'roast_target', 'genre']

/** Roast-target value meaning "roast the audience / the voters themselves". */
export const ROAST_THE_AUDIENCE = 'audience'

/** Kinds that steer the *content* of a turn (applied through a hidden instruction). */
export const STEERING_VOTE_KINDS: readonly PartyVoteKind[] = ['topic', 'roast_target', 'genre']

export interface PartyBallot {
  voter: string
  kind: PartyVoteKind
  value: string
  /** Monotonic cast order (tie-break: the value that was voted for first wins). */
  seq: number
}

/** What the audience decided for one turn. Every field is optional: absent = no vote landed. */
export interface PartyDirective {
  topic?: string
  /** Agent id, or `ROAST_THE_AUDIENCE`. */
  roastTargetId?: string
  genre?: string
  /** Agent id that takes the next rotation turn. */
  nextSpeakerId?: string
}

/** Longest free-text vote value (topic / genre) that reaches a prompt. */
export const MAX_VOTE_TEXT = 80

export function isPartyVoteKind(value: unknown): value is PartyVoteKind {
  return typeof value === 'string' && (PARTY_VOTE_KINDS as readonly string[]).includes(value)
}

/**
 * Free-text votes go straight into a prompt, so strip anything that reads as structure:
 * control characters, brackets (stage tokens like `[prop:mug]`), `###` stop markers,
 * `SFX:`/`PROP:` cues, and quotes that would break the instruction's own quoting.
 */
export function sanitizeVoteText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\b(?:SFX|PROP):\S*/gi, ' ')
    .replace(/[[\](){}<>#"`*_\\|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_VOTE_TEXT)
    .trim()
}

/** Tally of one vote kind: winning value + counts (for the panel's live bars). */
export interface VoteTally {
  winner: string | null
  counts: { value: string; votes: number }[]
}

/**
 * Plurality tally. Ties go to the value whose first vote came earliest, so the result never
 * depends on Map iteration order or a coin flip.
 */
export function tallyBallots(ballots: readonly PartyBallot[]): VoteTally {
  const byValue = new Map<string, { votes: number; firstSeq: number }>()
  for (const b of ballots) {
    const entry = byValue.get(b.value)
    if (entry) {
      entry.votes++
      entry.firstSeq = Math.min(entry.firstSeq, b.seq)
    } else {
      byValue.set(b.value, { votes: 1, firstSeq: b.seq })
    }
  }
  const ranked = [...byValue.entries()]
    .map(([value, e]) => ({ value, votes: e.votes, firstSeq: e.firstSeq }))
    .sort((a, b) => b.votes - a.votes || a.firstSeq - b.firstSeq)
  return {
    winner: ranked[0]?.value ?? null,
    counts: ranked.map(({ value, votes }) => ({ value, votes })),
  }
}

/**
 * One ballot per (voter, kind). Re-voting replaces the voter's earlier choice;
 * voting the same value again withdraws it (tap-to-toggle).
 */
export class BallotBox {
  private ballots = new Map<string, PartyBallot>()
  private seq = 0

  private static key(voter: string, kind: PartyVoteKind): string {
    return `${kind}\u0000${voter}`
  }

  /**
   * Returns `'cast'`, `'changed'`, `'withdrawn'`, or `'rejected'` (empty value / bad kind).
   * Free-text kinds are sanitized here so every stored value is prompt-safe.
   */
  cast(voter: string, kind: PartyVoteKind, rawValue: string): 'cast' | 'changed' | 'withdrawn' | 'rejected' {
    if (!isPartyVoteKind(kind) || !voter) return 'rejected'
    const value = kind === 'topic' || kind === 'genre' ? sanitizeVoteText(rawValue) : rawValue.trim()
    if (!value) return 'rejected'
    const key = BallotBox.key(voter, kind)
    const prev = this.ballots.get(key)
    if (prev && prev.value === value) {
      this.ballots.delete(key)
      return 'withdrawn'
    }
    this.ballots.set(key, { voter, kind, value, seq: ++this.seq })
    return prev ? 'changed' : 'cast'
  }

  list(kind?: PartyVoteKind): PartyBallot[] {
    const all = [...this.ballots.values()]
    return (kind ? all.filter((b) => b.kind === kind) : all).sort((a, b) => a.seq - b.seq)
  }

  has(kind?: PartyVoteKind): boolean {
    return kind ? this.list(kind).length > 0 : this.ballots.size > 0
  }

  tally(kind: PartyVoteKind): VoteTally {
    return tallyBallots(this.list(kind))
  }

  /** Remove (and return the winner of) one kind's ballots. */
  take(kind: PartyVoteKind): string | null {
    const { winner } = this.tally(kind)
    for (const [key, b] of this.ballots) if (b.kind === kind) this.ballots.delete(key)
    return winner
  }

  clear(): void {
    this.ballots.clear()
  }

  /** Restore ballots (snapshot import). Sequence continues past the highest restored seq. */
  load(ballots: readonly PartyBallot[]): void {
    this.ballots.clear()
    for (const b of [...ballots].sort((x, y) => x.seq - y.seq)) {
      if (!isPartyVoteKind(b.kind) || !b.voter || !b.value) continue
      this.ballots.set(BallotBox.key(b.voter, b.kind), { ...b })
      this.seq = Math.max(this.seq, b.seq)
    }
  }
}

export function isEmptyDirective(d: PartyDirective): boolean {
  return !d.topic && !d.roastTargetId && !d.genre && !d.nextSpeakerId
}

/**
 * Hidden instruction for a turn's directive. `includeGenre` is for loops without a production
 * card (the classic improv quick-start) — Director modes carry the genre on the card instead.
 * Next-speaker votes change who talks, not what they say, so they add nothing here.
 */
export function compilePartyInstruction(
  d: PartyDirective,
  nameOf: (agentId: string) => string,
  speakerId: string,
  options: { includeGenre?: boolean } = {},
): string | null {
  const lines: string[] = []
  if (d.topic) {
    lines.push(`AUDIENCE VOTE: the crowd voted to steer the scene toward "${d.topic}". Bring it in now, in character.`)
  }
  if (d.roastTargetId) {
    if (d.roastTargetId === ROAST_THE_AUDIENCE) {
      lines.push('AUDIENCE VOTE: the crowd wants to be roasted. Turn to the audience and roast them, playfully.')
    } else if (d.roastTargetId === speakerId) {
      lines.push('AUDIENCE VOTE: the crowd voted for you to be roasted. Roast yourself, self-deprecating and quick.')
    } else {
      lines.push(`AUDIENCE VOTE: the crowd voted to roast ${nameOf(d.roastTargetId)}. Land one sharp, playful roast of them.`)
    }
  }
  if (options.includeGenre && d.genre) {
    lines.push(`AUDIENCE VOTE: play the scene as a ${d.genre}. Keep the characters, change the genre.`)
  }
  return lines.length ? lines.join('\n') : null
}

/** One-line chat-log summary: `🗳️ Audience vote → topic "pickles" · roast Chad · next: Unit-734`. */
export function describeDirective(d: PartyDirective, nameOf: (agentId: string) => string): string {
  const parts: string[] = []
  if (d.topic) parts.push(`topic "${d.topic}"`)
  if (d.roastTargetId) parts.push(`roast ${d.roastTargetId === ROAST_THE_AUDIENCE ? 'the audience' : nameOf(d.roastTargetId)}`)
  if (d.genre) parts.push(`genre: ${d.genre}`)
  if (d.nextSpeakerId) parts.push(`next: ${nameOf(d.nextSpeakerId)}`)
  return `🗳️ Audience vote → ${parts.join(' · ')}`
}

/** Instruction for the agent answering a human performer's line. */
export function compileHumanReplyInstruction(humanName: string): string {
  return `A human performer, ${humanName}, is on stage with you and just spoke. Answer them directly and generously: "yes, and" their line, stay in character, and keep it short.`
}
