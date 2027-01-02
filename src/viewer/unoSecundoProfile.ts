/**
 * Uno Secundo — the viewer's double.
 *
 * Everything the show learns about the person watching (photos, voice, how they talk, looks,
 * personality, what they said about themselves) is gathered into one versioned profile that
 * lives only in this browser (IndexedDB, see profileStore.ts). The profile compiles to the
 * persona prompt of a sixth speaker that impersonates the viewer.
 *
 * `neural` holds "brain tensor" data: references to binary tensors stored alongside the profile.
 * Today that is the face, voice and persona embeddings and the voice print the double is cloned
 * from (see ViewerHub.ts); the shape also fits
 * LoRA deltas, activation snapshots… so later backends do not need a migration.
 */
import { z } from 'zod'
import { SUPERTONIC_STYLE_IDS, type SupertonicStyleId } from '../audio/voiceMap'
import { analyzeSpeech, describeSpeech } from './speechTraits'
import { VOICE_PRINT } from './cloning/cloningModels'
import { VOICE_EMBEDDING } from './embeddings/embeddingModels'
import { pickRelevant } from './personaRetrieval'

export const UNO_SECUNDO_AGENT_ID = 'uno_secundo'
export const PROFILE_VERSION = 1

/** Max photos / quotes kept — the profile is prompt input, not an archive. */
export const MAX_PHOTOS = 4
export const MAX_QUOTES = 60
export const MAX_FACTS = 30

export const AppearanceSchema = z.object({
  hair: z.string().max(80).optional(),
  face: z.string().max(120).optional(),
  clothing: z.string().max(120).optional(),
  vibe: z.string().max(120).optional(),
  /** Funny, kind details a comedian would riff on (glasses, a mug, the bookshelf behind them). */
  details: z.array(z.string().max(80)).max(6).optional(),
})
export type Appearance = z.infer<typeof AppearanceSchema>

export const PersonalitySchema = z.object({
  /** 3–6 adjectives. */
  traits: z.array(z.string().max(40)).max(6),
  humor: z.string().max(120).optional(),
  /** Things they care about / keep coming back to. */
  obsessions: z.array(z.string().max(60)).max(5).optional(),
  /** One-line summary in third person. */
  summary: z.string().max(240).optional(),
})
export type Personality = z.infer<typeof PersonalitySchema>

export const TensorRefSchema = z.object({
  /** e.g. "face_embedding", "voice_embedding", "persona_lora.layer3.A" */
  name: z.string().max(120),
  shape: z.array(z.number().int().nonnegative()).max(8),
  dtype: z.enum(['float32', 'float16', 'int8', 'uint8']),
  /** Key into the profile store's `tensors` object store. */
  key: z.string().max(200),
  /** Free-form provenance: which model / version produced it. */
  source: z.string().max(200).optional(),
  createdAt: z.number(),
})
export type TensorRef = z.infer<typeof TensorRefSchema>

const PhotoSchema = z.object({
  /** Small JPEG data URL (≤ 512 px long edge). */
  dataUrl: z.string().startsWith('data:image/'),
  source: z.enum(['webcam', 'upload']),
  takenAt: z.number(),
})

export const UnoSecundoProfileSchema = z.object({
  version: z.literal(PROFILE_VERSION),
  name: z.string().max(60).default(''),
  createdAt: z.number(),
  updatedAt: z.number(),
  photos: z.array(PhotoSchema).max(MAX_PHOTOS).default([]),
  appearance: AppearanceSchema.default({}),
  /** The viewer's own lines (speech recognition or typed), newest last. */
  quotes: z.array(z.string().max(400)).max(MAX_QUOTES).default([]),
  /** Facts the viewer stated about themselves during the interview. */
  facts: z.array(z.string().max(200)).max(MAX_FACTS).default([]),
  personality: PersonalitySchema.optional(),
  voice: z
    .object({
      pitchHz: z.number().positive().optional(),
      /** Speaking rate in syllables per second of speech. */
      rate: z.number().positive().optional(),
      style: z.enum(SUPERTONIC_STYLE_IDS as unknown as [SupertonicStyleId, ...SupertonicStyleId[]]).optional(),
      /** Key of the raw mic sample in the store's `blobs` object store (what the double is cloned from). */
      sampleKey: z.string().optional(),
    })
    .default({}),
  /** Viewer's ratings of the double: +1 "that's so me", -1 "not me", with the line rated. */
  feedback: z.array(z.object({ line: z.string().max(400), score: z.union([z.literal(1), z.literal(-1)]) })).max(40).default([]),
  /** Brain-tensor data (see file header). */
  neural: z.object({ version: z.literal(0), tensors: z.array(TensorRefSchema).max(256) }).default({ version: 0, tensors: [] }),
})
export type UnoSecundoProfile = z.infer<typeof UnoSecundoProfileSchema>

export function emptyProfile(now = Date.now()): UnoSecundoProfile {
  return UnoSecundoProfileSchema.parse({ version: PROFILE_VERSION, createdAt: now, updatedAt: now })
}

/** Parse untrusted stored data; null when it is not a valid profile. */
export function parseProfile(raw: unknown): UnoSecundoProfile | null {
  const r = UnoSecundoProfileSchema.safeParse(raw)
  return r.success ? r.data : null
}

function pushCapped<T>(list: readonly T[], item: T, cap: number): T[] {
  return [...list, item].slice(-cap)
}

/** Immutable updaters — each returns a new profile with `updatedAt` bumped. */
export const ProfileOps = {
  addQuote(p: UnoSecundoProfile, line: string): UnoSecundoProfile {
    const t = line.trim().slice(0, 400)
    if (!t) return p
    return { ...p, quotes: pushCapped(p.quotes, t, MAX_QUOTES), updatedAt: Date.now() }
  },
  addFact(p: UnoSecundoProfile, fact: string): UnoSecundoProfile {
    const t = fact.trim().slice(0, 200)
    if (!t || p.facts.includes(t)) return p
    return { ...p, facts: pushCapped(p.facts, t, MAX_FACTS), updatedAt: Date.now() }
  },
  addPhoto(p: UnoSecundoProfile, dataUrl: string, source: 'webcam' | 'upload'): UnoSecundoProfile {
    return { ...p, photos: pushCapped(p.photos, { dataUrl, source, takenAt: Date.now() }, MAX_PHOTOS), updatedAt: Date.now() }
  },
  setName(p: UnoSecundoProfile, name: string): UnoSecundoProfile {
    return { ...p, name: name.trim().slice(0, 60), updatedAt: Date.now() }
  },
  setAppearance(p: UnoSecundoProfile, a: Appearance): UnoSecundoProfile {
    return { ...p, appearance: { ...p.appearance, ...a }, updatedAt: Date.now() }
  },
  setPersonality(p: UnoSecundoProfile, personality: Personality): UnoSecundoProfile {
    return { ...p, personality, updatedAt: Date.now() }
  },
  setVoice(p: UnoSecundoProfile, voice: UnoSecundoProfile['voice']): UnoSecundoProfile {
    // The speaker tensors describe the old sample; drop them so the new one gets embedded.
    const tensors = voice.sampleKey === p.voice.sampleKey ? p.neural.tensors : p.neural.tensors.filter((t) => t.name !== VOICE_EMBEDDING && t.name !== VOICE_PRINT)
    return { ...p, voice: { ...p.voice, ...voice }, neural: { ...p.neural, tensors }, updatedAt: Date.now() }
  },
  rate(p: UnoSecundoProfile, line: string, score: 1 | -1): UnoSecundoProfile {
    return { ...p, feedback: pushCapped(p.feedback, { line: line.slice(0, 400), score }, 40), updatedAt: Date.now() }
  },
  addTensorRef(p: UnoSecundoProfile, ref: TensorRef): UnoSecundoProfile {
    const tensors = [...p.neural.tensors.filter((t) => t.name !== ref.name), ref].slice(-256)
    return { ...p, neural: { version: 0, tensors }, updatedAt: Date.now() }
  },
}

/** 0–100: how much the double has to work with (drives the "learning" meter and phase gating). */
export function profileCompleteness(p: UnoSecundoProfile): number {
  let score = 0
  if (p.name) score += 10
  if (p.photos.length) score += 10
  if (Object.values(p.appearance).some((v) => (Array.isArray(v) ? v.length : v))) score += 15
  score += Math.min(25, p.quotes.length * 3)
  score += Math.min(20, p.facts.length * 4)
  if (p.personality?.traits.length) score += 15
  if (p.voice.style) score += 5
  return Math.min(100, score)
}

function appearanceLine(a: Appearance): string {
  const bits = [a.hair && `hair: ${a.hair}`, a.face && `face: ${a.face}`, a.clothing && `wearing ${a.clothing}`, a.vibe && `vibe: ${a.vibe}`]
    .filter(Boolean)
  if (a.details?.length) bits.push(`notable: ${a.details.join(', ')}`)
  return bits.join('; ')
}

/**
 * System prompt for the double. It plays the viewer *affectionately* — an impression, not a
 * roast — and never invents sensitive facts the viewer did not give. With a `topic` (what the
 * double is about to respond to) the facts and real lines are the ones that bear on it.
 */
export function buildDoublePersona(p: UnoSecundoProfile, topic = ''): string {
  const who = p.name || 'the audience member'
  const lines: string[] = [
    `You are UNO SECUNDO: a live, affectionate impersonation of ${who}, the person watching this show.`,
    `Speak in first person AS ${who}. Exaggerate their quirks like a good celebrity impression, but stay warm — the real ${who} is watching.`,
    `Never invent private or sensitive details (health, money, relationships, address) they did not share. Keep turns to 1–3 sentences.`,
  ]
  const look = appearanceLine(p.appearance)
  if (look) lines.push(`How you look: ${look}.`)
  if (p.personality) {
    lines.push(`Personality: ${p.personality.traits.join(', ')}.`)
    if (p.personality.humor) lines.push(`Sense of humor: ${p.personality.humor}.`)
    if (p.personality.obsessions?.length) lines.push(`You keep bringing up: ${p.personality.obsessions.join(', ')}.`)
  }
  if (p.facts.length) lines.push(`Things you said about yourself: ${pickRelevant(p.facts, topic, 12).join(' | ')}.`)
  const speech = describeSpeech(analyzeSpeech(p.quotes))
  if (speech) lines.push(`How you talk: ${speech}.`)
  const samples = pickRelevant(p.quotes, topic, 4)
  if (samples.length) lines.push(`Real lines of yours to echo (do not just repeat them): ${samples.map((q) => `"${q}"`).join(' ')}`)
  const liked = p.feedback.filter((f) => f.score > 0).slice(-3)
  const missed = p.feedback.filter((f) => f.score < 0).slice(-3)
  if (liked.length) lines.push(`The real you said these impressions were spot on — do more like them: ${liked.map((f) => `"${f.line}"`).join(' ')}`)
  if (missed.length) lines.push(`The real you said these were NOT them — avoid this: ${missed.map((f) => `"${f.line}"`).join(' ')}`)
  return lines.join('\n')
}

/** Display name of the double on stage. */
export function doubleName(p: UnoSecundoProfile): string {
  return p.name ? `${p.name} II` : 'Uno Secundo'
}
