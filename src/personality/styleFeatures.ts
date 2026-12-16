/**
 * Style features: a compact, mergeable fingerprint of *how* someone talks — sentence length,
 * punctuation habits, fillers, catchphrases — extracted from plain chat lines. Pure and
 * dependency-free so it runs in modes, workers and tests alike.
 *
 * Nothing here stores the raw lines: a record keeps only rates, counts and a few short
 * recurring phrases, so it stays small enough for localStorage / HF sync and does not
 * become a transcript of the user.
 */

/** A recurring phrase and how often it was seen. */
export interface PhraseCount {
  text: string
  count: number
}

export interface StyleFeatures {
  /** Lines analysed (all sessions merged). */
  sampleCount: number
  /** Words analysed (merge weight). */
  wordCount: number
  sentenceCount: number
  avgSentenceWords: number
  sentenceWordsStdev: number
  avgWordLength: number
  /** Distinct words / words, over the most recent batch (0..1). */
  typeTokenRatio: number
  /** Per sentence. */
  questionRate: number
  exclamationRate: number
  /** Per line. */
  ellipsisRate: number
  /** Lines that start in lowercase. */
  lowercaseRate: number
  /** Per word. */
  emojiRate: number
  shoutRate: number
  contractionRate: number
  fillerRate: number
  digitRate: number
  fillers: PhraseCount[]
  catchphrases: PhraseCount[]
  signatureWords: PhraseCount[]
}

/** Spoken fillers and tics. Multi-word entries are matched as phrases. */
export const FILLERS = [
  'you know', 'i mean', 'sort of', 'kind of', 'like', 'um', 'uh', 'umm', 'honestly', 'literally',
  'basically', 'actually', 'kinda', 'anyway', 'lol', 'tbh', 'ngl', 'right', 'so yeah', 'whatever',
] as const

/** Words of fillers are reported as fillers, not as signature words. */
const FILLER_WORDS = new Set<string>(FILLERS.flatMap((f) => f.split(' ')))

const STOPWORDS = new Set(
  ('a an and are as at be been but by can could did do does for from had has have he her him his i if in into is it its ' +
    "just me my no not of on or our out she so than that the their them then there they this to too up us was we were " +
    "what when which who will with would you your i'm it's don't that's yes yeah ok okay oh").split(' '),
)

const MAX_PHRASES = 8
const EMOJI_RE = /\p{Extended_Pictographic}/gu
const WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}'’]*/gu

function round(v: number, digits = 4): number {
  const f = 10 ** digits
  return Math.round(v * f) / f
}

function splitSentences(line: string): string[] {
  return line
    .split(/(?<=[.!?…])\s+|\n+/u)
    .map((s) => s.trim())
    .filter((s) => /[\p{L}\p{N}]/u.test(s))
}

function topPhrases(counts: Map<string, number>, min: number): PhraseCount[] {
  return [...counts.entries()]
    .filter(([text, c]) => c >= min && text.length <= 64)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_PHRASES)
    .map(([text, count]) => ({ text, count }))
}

function bump(map: Map<string, number>, key: string, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by)
}

export function emptyStyle(): StyleFeatures {
  return {
    sampleCount: 0, wordCount: 0, sentenceCount: 0,
    avgSentenceWords: 0, sentenceWordsStdev: 0, avgWordLength: 0, typeTokenRatio: 0,
    questionRate: 0, exclamationRate: 0, ellipsisRate: 0, lowercaseRate: 0,
    emojiRate: 0, shoutRate: 0, contractionRate: 0, fillerRate: 0, digitRate: 0,
    fillers: [], catchphrases: [], signatureWords: [],
  }
}

/** Analyse a batch of lines (one chat message each). Empty / whitespace lines are ignored. */
export function extractStyleFeatures(lines: readonly string[]): StyleFeatures {
  const samples = lines.map((l) => l.trim()).filter((l) => l.length > 0)
  if (samples.length === 0) return emptyStyle()

  const sentenceLens: number[] = []
  let questions = 0, exclaims = 0, ellipses = 0, lowercaseStarts = 0
  let words = 0, letters = 0, emojis = 0, shouts = 0, contractions = 0, digits = 0, fillerHits = 0
  const vocab = new Set<string>()
  const fillerCounts = new Map<string, number>()
  const wordCounts = new Map<string, number>()
  /** n-gram → number of distinct lines it appears in (a catchphrase recurs across lines). */
  const ngramLines = new Map<string, number>()

  for (const sample of samples) {
    if (/(\.\.\.|…)/u.test(sample)) ellipses++
    const firstLetter = sample.match(/\p{L}/u)?.[0]
    if (firstLetter && firstLetter === firstLetter.toLowerCase() && firstLetter !== firstLetter.toUpperCase()) lowercaseStarts++
    emojis += sample.match(EMOJI_RE)?.length ?? 0

    for (const sentence of splitSentences(sample)) {
      const n = sentence.match(WORD_RE)?.length ?? 0
      if (n === 0) continue
      sentenceLens.push(n)
      if (sentence.includes('?')) questions++
      if (sentence.includes('!')) exclaims++
    }

    const raw = sample.match(WORD_RE) ?? []
    const lower = raw.map((w) => w.toLowerCase().replace(/’/g, "'"))
    words += raw.length
    for (let i = 0; i < raw.length; i++) {
      const w = raw[i]
      letters += w.length
      vocab.add(lower[i])
      if (w.length >= 2 && /\p{Lu}/u.test(w) && w === w.toUpperCase() && !/^\p{N}+$/u.test(w)) shouts++
      if (/['’]/u.test(w)) contractions++
      if (/\p{N}/u.test(w)) digits++
      if (!STOPWORDS.has(lower[i]) && !FILLER_WORDS.has(lower[i]) && lower[i].length > 2 && !/^\p{N}+$/u.test(lower[i])) bump(wordCounts, lower[i])
    }

    const joined = ` ${lower.join(' ')} `
    for (const f of FILLERS) {
      const hits = joined.split(` ${f} `).length - 1
      if (hits > 0) {
        fillerHits += hits
        bump(fillerCounts, f, hits)
      }
    }

    const seen = new Set<string>()
    for (const n of [2, 3]) {
      for (let i = 0; i + n <= lower.length; i++) {
        const gram = lower.slice(i, i + n)
        if (gram.every((g) => STOPWORDS.has(g))) continue
        seen.add(gram.join(' '))
      }
    }
    for (const g of seen) bump(ngramLines, g)
  }

  const sentenceCount = sentenceLens.length
  const mean = sentenceCount ? sentenceLens.reduce((a, b) => a + b, 0) / sentenceCount : 0
  const variance = sentenceCount ? sentenceLens.reduce((a, b) => a + (b - mean) ** 2, 0) / sentenceCount : 0
  const perWord = (v: number) => (words ? round(v / words) : 0)
  const perSentence = (v: number) => (sentenceCount ? round(v / sentenceCount) : 0)

  // A trigram that recurs makes its bigrams recur too; keep only the longest form.
  const phrases = topPhrases(ngramLines, 2)
  const catchphrases = phrases.filter((p) => !phrases.some((q) => q !== p && q.text.includes(p.text) && q.count >= p.count))

  return {
    sampleCount: samples.length,
    wordCount: words,
    sentenceCount,
    avgSentenceWords: round(mean, 2),
    sentenceWordsStdev: round(Math.sqrt(variance), 2),
    avgWordLength: words ? round(letters / words, 2) : 0,
    typeTokenRatio: words ? round(vocab.size / words) : 0,
    questionRate: perSentence(questions),
    exclamationRate: perSentence(exclaims),
    ellipsisRate: round(ellipses / samples.length),
    lowercaseRate: round(lowercaseStarts / samples.length),
    emojiRate: perWord(emojis),
    shoutRate: perWord(shouts),
    contractionRate: perWord(contractions),
    fillerRate: perWord(fillerHits),
    digitRate: perWord(digits),
    fillers: topPhrases(fillerCounts, 1),
    catchphrases,
    signatureWords: topPhrases(wordCounts, 2),
  }
}

function mergePhrases(a: readonly PhraseCount[], b: readonly PhraseCount[]): PhraseCount[] {
  const m = new Map<string, number>()
  for (const p of [...a, ...b]) bump(m, p.text, p.count)
  return topPhrases(m, 1)
}

/**
 * Combine two feature sets as if their lines had been analysed together (rates are weighted by
 * the unit they are measured per). Phrase lists sum their counts and keep the top entries, so a
 * record keeps learning across sessions without storing the lines themselves.
 */
export function mergeStyleFeatures(a: StyleFeatures, b: StyleFeatures): StyleFeatures {
  if (a.sampleCount === 0) return b
  if (b.sampleCount === 0) return a
  const w = (x: number, y: number, wa: number, wb: number, digits = 4) => (wa + wb ? round((x * wa + y * wb) / (wa + wb), digits) : 0)
  const byWord = (k: keyof StyleFeatures) => w(a[k] as number, b[k] as number, a.wordCount, b.wordCount)
  const bySentence = (k: keyof StyleFeatures, digits = 4) =>
    w(a[k] as number, b[k] as number, a.sentenceCount, b.sentenceCount, digits)
  const bySample = (k: keyof StyleFeatures) => w(a[k] as number, b[k] as number, a.sampleCount, b.sampleCount)

  // Pooled standard deviation around the merged mean.
  const n = a.sentenceCount + b.sentenceCount
  const mean = n ? (a.avgSentenceWords * a.sentenceCount + b.avgSentenceWords * b.sentenceCount) / n : 0
  const pooled = n
    ? Math.sqrt(
        (a.sentenceCount * (a.sentenceWordsStdev ** 2 + (a.avgSentenceWords - mean) ** 2) +
          b.sentenceCount * (b.sentenceWordsStdev ** 2 + (b.avgSentenceWords - mean) ** 2)) / n,
      )
    : 0

  return {
    sampleCount: a.sampleCount + b.sampleCount,
    wordCount: a.wordCount + b.wordCount,
    sentenceCount: n,
    avgSentenceWords: round(mean, 2),
    sentenceWordsStdev: round(pooled, 2),
    avgWordLength: w(a.avgWordLength, b.avgWordLength, a.wordCount, b.wordCount, 2),
    typeTokenRatio: byWord('typeTokenRatio'),
    questionRate: bySentence('questionRate'),
    exclamationRate: bySentence('exclamationRate'),
    ellipsisRate: bySample('ellipsisRate'),
    lowercaseRate: bySample('lowercaseRate'),
    emojiRate: byWord('emojiRate'),
    shoutRate: byWord('shoutRate'),
    contractionRate: byWord('contractionRate'),
    fillerRate: byWord('fillerRate'),
    digitRate: byWord('digitRate'),
    fillers: mergePhrases(a.fillers, b.fillers),
    catchphrases: mergePhrases(a.catchphrases, b.catchphrases),
    signatureWords: mergePhrases(a.signatureWords, b.signatureWords),
  }
}

/**
 * The style embedding's axes, in order. Each value is in [0, 1]. The order is part of the
 * record format (version 1): append new axes at the end and bump the version, never reorder.
 */
export const STYLE_AXES = [
  'verbosity', 'variability', 'wordLength', 'lexicalRichness', 'inquisitive', 'exclamatory',
  'trailing', 'emoji', 'shouting', 'casual', 'contractions', 'fillers', 'numeric',
] as const
export type StyleAxis = (typeof STYLE_AXES)[number]

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0)

/** Saturating map of features → the [0, 1] axes of {@link STYLE_AXES}. */
export function styleEmbedding(s: StyleFeatures): number[] {
  const axes: Record<StyleAxis, number> = {
    verbosity: s.avgSentenceWords / 25,
    variability: s.sentenceWordsStdev / 12,
    wordLength: (s.avgWordLength - 3) / 4,
    lexicalRichness: s.typeTokenRatio,
    inquisitive: s.questionRate,
    exclamatory: s.exclamationRate,
    trailing: s.ellipsisRate,
    emoji: s.emojiRate * 10,
    shouting: s.shoutRate * 10,
    casual: s.lowercaseRate,
    contractions: s.contractionRate * 8,
    fillers: s.fillerRate * 10,
    numeric: s.digitRate * 10,
  }
  return STYLE_AXES.map((k) => round(clamp01(axes[k]), 3))
}

/** Embedding as a name → value map (handy for mapping code; the record stores the array). */
export function embeddingByAxis(embedding: readonly number[]): Record<StyleAxis, number> {
  return Object.fromEntries(STYLE_AXES.map((k, i) => [k, embedding[i] ?? 0])) as Record<StyleAxis, number>
}
