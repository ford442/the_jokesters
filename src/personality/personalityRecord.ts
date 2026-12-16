import { z } from 'zod'
import {
  STYLE_AXES,
  emptyStyle,
  extractStyleFeatures,
  mergeStyleFeatures,
  styleEmbedding,
  type StyleFeatures,
} from './styleFeatures'
import {
  LOBES,
  NEUROMODULATORS,
  PROFILE_LIMITS,
  TENSOR_DIM,
  base64ToBytes,
  blendProfile,
  buildSeedVolume,
  bytesToBase64,
  neuromodulatorMixFromEmbedding,
  regionWeightsFromEmbedding,
  tensorSeed,
} from './brainSeed'

/**
 * Personality record: one person's or character's talking style plus a "brain" descriptor that
 * seeds a 32³ tensor field. Shared JSON format for the_jokesters, ford442/brain_viz and
 * ford442/weeks_on_fire — see docs/PERSONALITY_RECORDS.md and
 * docs/schemas/personality-record.v1.schema.json (generated from this zod schema; a unit test
 * keeps them in step).
 */

export const PERSONALITY_RECORD_FORMAT = 'personality-record'
export const PERSONALITY_RECORD_VERSION = 1
/** Voxel order of `brain.tensor.volume`, spelled out so a reader cannot get it wrong. */
export const TENSOR_INDEX_ORDER = 'z*dim*dim+y*dim+x'
export const MAX_RECORD_PERSONA_CHARS = 600

const unit = z.number().min(0).max(1)
const nonNeg = z.number().min(0)
const phraseSchema = z.object({ text: z.string().min(1).max(64), count: z.number().int().min(1) })
const phrases = z.array(phraseSchema).max(16)
const lobeRecord = <T extends z.ZodType>(v: T) => z.object({ frontal: v, occipital: v, temporal: v, parietal: v })
const range = (lim: readonly [number, number]) => z.number().min(lim[0]).max(lim[1])

export const styleFeaturesSchema = z.object({
  sampleCount: z.number().int().min(0),
  wordCount: z.number().int().min(0),
  sentenceCount: z.number().int().min(0),
  avgSentenceWords: nonNeg,
  sentenceWordsStdev: nonNeg,
  avgWordLength: nonNeg,
  typeTokenRatio: unit,
  questionRate: unit,
  exclamationRate: unit,
  ellipsisRate: unit,
  lowercaseRate: unit,
  emojiRate: nonNeg,
  shoutRate: unit,
  contractionRate: unit,
  fillerRate: nonNeg,
  digitRate: unit,
  fillers: phrases,
  catchphrases: phrases,
  signatureWords: phrases,
})

export const neuromodulatorProfileSchema = z.object({
  name: z.string().max(64),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  diffusionRate: range(PROFILE_LIMITS.diffusionRate),
  decayRate: range(PROFILE_LIMITS.decayRate),
  pulseSaturation: range(PROFILE_LIMITS.pulseSaturation),
  trailLength: range(PROFILE_LIMITS.trailLength),
  retentionBias: lobeRecord(range(PROFILE_LIMITS.retentionBias)),
})

const VOLUME_B64_MAX = Math.ceil((TENSOR_DIM ** 3 * 4) / 3) + 4

export const personalityRecordSchema = z.object({
  format: z.literal(PERSONALITY_RECORD_FORMAT),
  version: z.literal(PERSONALITY_RECORD_VERSION),
  /** Stable slug; also the storage key. */
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  kind: z.enum(['user', 'agent', 'character']),
  name: z.string().trim().min(1).max(64),
  /** Which app wrote it and what it describes there (e.g. a cast slot id). */
  source: z.object({ app: z.string().max(40), ref: z.string().max(120).optional() }).optional(),
  createdAt: z.number().int().min(0),
  updatedAt: z.number().int().min(0),
  /** Optional free-text persona (agents / characters). */
  persona: z.string().max(MAX_RECORD_PERSONA_CHARS).optional(),
  style: styleFeaturesSchema,
  /** Values on the axes of `STYLE_AXES`, in that order. */
  embedding: z.array(unit).length(STYLE_AXES.length),
  brain: z.object({
    regions: lobeRecord(unit),
    neuromodulators: z.object(Object.fromEntries(NEUROMODULATORS.map((k) => [k, unit])) as Record<(typeof NEUROMODULATORS)[number], typeof unit>),
    /** brain_viz NeuromodulatorProfile — feed to `visualizerAPI.setNeuromodulatorParams`. */
    profile: neuromodulatorProfileSchema,
    tensor: z.object({
      dim: z.literal(TENSOR_DIM),
      seed: z.number().int().min(0).max(0xffffffff),
      index: z.literal(TENSOR_INDEX_ORDER),
      /** Optional baked activity volume: dim³ bytes, activity = byte / 255. Omitted → rebuild from seed + regions. */
      volume: z
        .object({ encoding: z.literal('u8-base64'), data: z.string().max(VOLUME_B64_MAX).regex(/^[A-Za-z0-9+/]*={0,2}$/) })
        .optional(),
    }),
  }),
  /** Suggested LLM sampling for whoever plays this personality. */
  sampling: z.object({ temperature: z.number().min(0).max(1.5), top_p: z.number().min(0.1).max(1) }).optional(),
})
export type PersonalityRecord = z.infer<typeof personalityRecordSchema>
export type PersonalityKind = PersonalityRecord['kind']

export interface RecordValidation {
  ok: boolean
  record?: PersonalityRecord
  errors: string[]
}

/** Validate untrusted data (another app's export, a cloud file). Never throws. */
export function validatePersonalityRecord(raw: unknown): RecordValidation {
  const parsed = personalityRecordSchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.slice(0, 8).map((i) => `${i.path.join('.') || 'record'}: ${i.message}`) }
  }
  const vol = parsed.data.brain.tensor.volume
  if (vol && base64ToBytes(vol.data).length !== TENSOR_DIM ** 3) {
    return { ok: false, errors: [`brain.tensor.volume: expected ${TENSOR_DIM ** 3} bytes`] }
  }
  return { ok: true, record: parsed.data, errors: [] }
}

export function parsePersonalityRecord(text: string): RecordValidation {
  try {
    return validatePersonalityRecord(JSON.parse(text))
  } catch {
    return { ok: false, errors: ['Not valid JSON.'] }
  }
}

/** Lowercase slug usable as a record id. */
export function personalityId(text: string): string {
  const slug = text.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|-+$/g, '').slice(0, 64)
  return slug || 'personality'
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** Suggested sampling: livelier writers get a hotter temperature. */
function samplingFor(embedding: readonly number[]): { temperature: number; top_p: number } {
  const [, variability, , richness, , exclamatory] = embedding
  return {
    temperature: Math.round(clamp(0.6 + 0.3 * exclamatory + 0.2 * variability, 0, 1.5) * 100) / 100,
    top_p: Math.round(clamp(0.85 + 0.1 * richness, 0.1, 1) * 100) / 100,
  }
}

export interface BuildRecordOptions {
  id: string
  kind: PersonalityKind
  name: string
  style: StyleFeatures
  persona?: string
  source?: { app: string; ref?: string }
  /** Keeps createdAt from an earlier version of the record. */
  previous?: PersonalityRecord | null
  /** Bake the 32³ volume into the record (~44 KB of base64). Default false: consumers rebuild it from the seed. */
  bakeVolume?: boolean
  now?: number
}

/** Derive everything else (embedding, brain, sampling) from the style. */
export function buildPersonalityRecord(opts: BuildRecordOptions): PersonalityRecord {
  const now = opts.now ?? Date.now()
  const embedding = styleEmbedding(opts.style)
  const regions = regionWeightsFromEmbedding(embedding)
  const neuromodulators = neuromodulatorMixFromEmbedding(embedding)
  const seed = tensorSeed(embedding)
  const record: PersonalityRecord = {
    format: PERSONALITY_RECORD_FORMAT,
    version: PERSONALITY_RECORD_VERSION,
    id: personalityId(opts.id),
    kind: opts.kind,
    name: opts.name.trim().slice(0, 64) || 'Unnamed',
    ...(opts.source ? { source: opts.source } : {}),
    createdAt: opts.previous?.createdAt ?? now,
    updatedAt: now,
    ...(opts.persona ? { persona: opts.persona.slice(0, MAX_RECORD_PERSONA_CHARS) } : {}),
    style: opts.style,
    embedding,
    brain: {
      regions,
      neuromodulators,
      profile: blendProfile(`${opts.name.trim().slice(0, 48) || 'Personality'} (personality)`, neuromodulators, regions),
      tensor: {
        dim: TENSOR_DIM,
        seed,
        index: TENSOR_INDEX_ORDER,
        ...(opts.bakeVolume ? { volume: { encoding: 'u8-base64' as const, data: bytesToBase64(buildSeedVolume(seed, regions)) } } : {}),
      },
    },
    sampling: samplingFor(embedding),
  }
  return record
}

/** Fold new lines into a record (or start one). Style merges, so repeated sessions keep learning. */
export function updatePersonalityRecord(
  previous: PersonalityRecord | null,
  lines: readonly string[],
  base: Omit<BuildRecordOptions, 'style' | 'previous'>,
): PersonalityRecord {
  const style = mergeStyleFeatures(previous?.style ?? emptyStyle(), extractStyleFeatures(lines))
  return buildPersonalityRecord({ ...base, persona: base.persona ?? previous?.persona, style, previous })
}

/** The record's seed volume: the baked one, else rebuilt from seed + regions. */
export function personalityVolume(record: PersonalityRecord): Uint8Array {
  const vol = record.brain.tensor.volume
  return vol ? base64ToBytes(vol.data) : buildSeedVolume(record.brain.tensor.seed, record.brain.regions, record.brain.tensor.dim)
}

/** Lines needed before a style description is worth acting on. */
export const MIN_STYLE_SAMPLES = 2

const pct = (v: number) => `${Math.round(v * 100)}%`
const quoteList = (xs: readonly { text: string }[], n: number) => xs.slice(0, n).map((p) => `"${p.text}"`).join(', ')

/**
 * Style constraints for whoever plays this personality, as a short hidden instruction.
 * Only traits that stand out are listed, so a plain writer gets a plain description.
 * Null when there is too little data to say anything.
 */
export function styleInstruction(record: Pick<PersonalityRecord, 'name' | 'style'>): string | null {
  const s = record.style
  if (s.sampleCount < MIN_STYLE_SAMPLES || s.wordCount < 6) return null
  const traits: string[] = []
  const len = s.avgSentenceWords
  traits.push(len <= 7 ? `very short sentences (~${Math.round(len)} words)` : len >= 18 ? `long, run-on sentences (~${Math.round(len)} words)` : `medium sentences (~${Math.round(len)} words)`)
  if (s.lowercaseRate >= 0.6) traits.push('starts lines in lowercase')
  if (s.questionRate >= 0.3) traits.push(`asks lots of questions (${pct(s.questionRate)} of sentences)`)
  if (s.exclamationRate >= 0.3) traits.push('uses lots of exclamation marks')
  if (s.ellipsisRate >= 0.25) traits.push('trails off with "..."')
  if (s.shoutRate >= 0.03) traits.push('SHOUTS some words in caps')
  if (s.emojiRate >= 0.02) traits.push('drops emoji')
  if (s.contractionRate >= 0.08) traits.push('heavy on contractions')
  else if (s.wordCount >= 40 && s.contractionRate < 0.01 && s.fillers.length === 0) traits.push('avoids contractions, oddly formal')
  if (s.digitRate >= 0.04) traits.push('quotes numbers')
  if (s.avgWordLength >= 5.5) traits.push('likes long words')
  if (s.fillers.length) traits.push(`fillers: ${quoteList(s.fillers, 3)}`)
  if (s.catchphrases.length) traits.push(`catchphrases: ${quoteList(s.catchphrases, 3)}`)
  if (s.signatureWords.length) traits.push(`favourite words: ${quoteList(s.signatureWords, 4)}`)
  return `Talk the way ${record.name} talks — ${traits.join('; ')}. Copy the mannerisms, not their exact sentences.`
}

/** One-line readout of the brain block (for on-stage banners and logs). */
export function brainSummary(record: PersonalityRecord): string {
  const { regions, neuromodulators } = record.brain
  const topLobe = LOBES.reduce((a, l) => (regions[l] > regions[a] ? l : a), LOBES[0])
  const topMod = NEUROMODULATORS.reduce((a, k) => (neuromodulators[k] > neuromodulators[a] ? k : a), NEUROMODULATORS[0])
  return `${topLobe} lobe ${pct(regions[topLobe])}, ${topMod} ${pct(neuromodulators[topMod])}, seed ${record.brain.tensor.seed.toString(16).padStart(8, '0')}`
}
