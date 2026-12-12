/**
 * Uno Secundo: speech-style fingerprint from the viewer's own transcribed or typed lines.
 * Pure — no DOM, no LLM — so the double can copy *how* the viewer talks even on tiny models.
 */

export interface SpeechTraits {
  /** Lines analyzed. */
  samples: number
  /** Mean words per line. */
  avgWords: number
  /** Filler words the viewer actually used, most frequent first. */
  fillers: string[]
  /** Repeated 2–3 word phrases (likely catchphrases), most frequent first. */
  catchphrases: string[]
  /** Share of lines that are questions (0–1). */
  questionRate: number
  /** Share of lines with "!" (0–1). */
  exclaimRate: number
  /** Share of lines with a swear word (0–1). Used only to set the double's tone, never quoted. */
  profanityRate: number
}

const FILLERS = [
  'um', 'uh', 'like', 'you know', 'i mean', 'basically', 'literally', 'actually', 'honestly',
  'kind of', 'sort of', 'so yeah', 'right', 'okay so', 'dude', 'man', 'bro',
]

const SWEARS = /\b(damn|hell|shit|fuck\w*|crap|ass)\b/i

const STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'on', 'is', 'it', 'i', 'you', 'that', 'this',
  'for', 'with', 'be', 'are', 'was', 'my', 'me', 'at', 'so',
])

function words(line: string): string[] {
  return line.toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').split(/\s+/).filter(Boolean)
}

function topKeys(counts: Map<string, number>, min: number, limit: number): string[] {
  return [...counts.entries()]
    .filter(([, n]) => n >= min)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([k]) => k)
}

export function analyzeSpeech(lines: readonly string[]): SpeechTraits {
  const clean = lines.map((l) => l.trim()).filter(Boolean)
  const n = clean.length
  if (n === 0) {
    return { samples: 0, avgWords: 0, fillers: [], catchphrases: [], questionRate: 0, exclaimRate: 0, profanityRate: 0 }
  }

  let totalWords = 0
  let questions = 0
  let exclaims = 0
  let swears = 0
  const fillerCounts = new Map<string, number>()
  const phraseCounts = new Map<string, number>()

  for (const line of clean) {
    const w = words(line)
    totalWords += w.length
    if (line.includes('?')) questions++
    if (line.includes('!')) exclaims++
    if (SWEARS.test(line)) swears++

    const joined = ` ${w.join(' ')} `
    for (const f of FILLERS) {
      const hits = joined.split(` ${f} `).length - 1
      if (hits > 0) fillerCounts.set(f, (fillerCounts.get(f) ?? 0) + hits)
    }

    const seen = new Set<string>()
    for (const size of [2, 3]) {
      for (let i = 0; i + size <= w.length; i++) {
        const gram = w.slice(i, i + size)
        if (gram.every((g) => STOP.has(g))) continue
        const key = gram.join(' ')
        if (seen.has(key)) continue // count once per line: a catchphrase recurs across lines
        seen.add(key)
        phraseCounts.set(key, (phraseCounts.get(key) ?? 0) + 1)
      }
    }
  }

  for (const f of FILLERS) phraseCounts.delete(f)

  return {
    samples: n,
    avgWords: Math.round((totalWords / n) * 10) / 10,
    fillers: topKeys(fillerCounts, 1, 4),
    catchphrases: topKeys(phraseCounts, 2, 3),
    questionRate: questions / n,
    exclaimRate: exclaims / n,
    profanityRate: swears / n,
  }
}

/** One prompt-ready sentence describing how the viewer talks (empty when there is nothing to say). */
export function describeSpeech(t: SpeechTraits): string {
  if (t.samples === 0) return ''
  const parts: string[] = []
  parts.push(t.avgWords < 7 ? 'talks in short, clipped lines' : t.avgWords > 18 ? 'talks in long, rambling run-ons' : 'talks in medium-length sentences')
  if (t.fillers.length) parts.push(`leans on fillers like "${t.fillers.join('", "')}"`)
  if (t.catchphrases.length) parts.push(`keeps saying "${t.catchphrases.join('", "')}"`)
  if (t.questionRate > 0.4) parts.push('answers questions with questions')
  if (t.exclaimRate > 0.4) parts.push('is excitable!')
  if (t.profanityRate > 0.3) parts.push('swears casually')
  return parts.join('; ')
}
