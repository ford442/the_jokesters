import { describe, expect, it } from 'vitest'
import { analyzeSpeech, describeSpeech } from '../../src/viewer/speechTraits'
import { estimatePitchHz, medianPitchHz, styleForPitch } from '../../src/viewer/voicePitch'
import {
  buildDoublePersona,
  doubleName,
  emptyProfile,
  parseProfile,
  profileCompleteness,
  ProfileOps,
  MAX_QUOTES,
} from '../../src/viewer/unoSecundoProfile'
import { MemoryProfileStore } from '../../src/viewer/profileStore'
import { ViewerHub } from '../../src/viewer/ViewerHub'
import { buildDoubleAgent, interviewLength, parseRating, INTERVIEW_QUESTIONS } from '../../src/Director/modes/UnoSecundoMode'
import { getMode } from '../../src/Director/modes/registry'

const stubSenses = { latestImage: () => null, dispose: () => {} } as never

describe('speechTraits', () => {
  it('finds fillers, catchphrases and rates', () => {
    const t = analyzeSpeech([
      'Honestly, like, the vibes are off!',
      'Like, the vibes are off again?',
      'I mean the vibes are off, you know!',
    ])
    expect(t.samples).toBe(3)
    expect(t.fillers).toContain('like')
    expect(t.catchphrases[0]).toMatch(/vibes are|vibes|are off/)
    expect(t.exclaimRate).toBeCloseTo(2 / 3)
    expect(describeSpeech(t)).toContain('fillers')
  })
  it('is empty for no lines', () => {
    expect(describeSpeech(analyzeSpeech(['', '  ']))).toBe('')
  })
})

describe('voicePitch', () => {
  const sine = (hz: number, rate = 16000, n = 16000) => {
    const a = new Float32Array(n)
    for (let i = 0; i < n; i++) a[i] = 0.5 * Math.sin((2 * Math.PI * hz * i) / rate)
    return a
  }
  it('estimates a pure tone', () => {
    expect(estimatePitchHz(sine(150).subarray(0, 2048), 16000)!).toBeGreaterThan(140)
    expect(medianPitchHz(sine(220), 16000)!).toBeCloseTo(220, -1)
  })
  it('returns null on silence and maps to styles', () => {
    expect(estimatePitchHz(new Float32Array(2048), 16000)).toBeNull()
    expect(styleForPitch(100)).toBe('M2')
    expect(styleForPitch(140)).toBe('M1')
    expect(styleForPitch(190)).toBe('F2')
    expect(styleForPitch(250)).toBe('F1')
    expect(styleForPitch(null)).toBeNull()
  })
})

describe('Uno Secundo profile', () => {
  it('round-trips through the schema and rejects junk', () => {
    const p = ProfileOps.addFact(ProfileOps.setName(emptyProfile(), 'Noah'), 'pet peeve: slow builds')
    expect(parseProfile(JSON.parse(JSON.stringify(p)))).toEqual(p)
    expect(parseProfile({ version: 99 })).toBeNull()
    expect(p.neural).toEqual({ version: 0, tensors: [] })
  })
  it('caps quotes and dedupes facts', () => {
    let p = emptyProfile()
    for (let i = 0; i < MAX_QUOTES + 5; i++) p = ProfileOps.addQuote(p, `line ${i}`)
    expect(p.quotes).toHaveLength(MAX_QUOTES)
    expect(p.quotes.at(-1)).toBe(`line ${MAX_QUOTES + 4}`)
    const f = ProfileOps.addFact(ProfileOps.addFact(p, 'x'), 'x')
    expect(f.facts).toEqual(['x'])
  })
  it('replaces tensor refs by name', () => {
    const ref = { name: 'face_embedding', shape: [512], dtype: 'float32' as const, key: 'k1', createdAt: 1 }
    const p = ProfileOps.addTensorRef(ProfileOps.addTensorRef(emptyProfile(), ref), { ...ref, key: 'k2' })
    expect(p.neural.tensors).toHaveLength(1)
    expect(p.neural.tensors[0].key).toBe('k2')
  })
  it('builds a persona from what the viewer said and rated', () => {
    let p = ProfileOps.setName(emptyProfile(), 'Noah')
    p = ProfileOps.addQuote(p, 'honestly the shaders are fine')
    p = ProfileOps.setPersonality(p, { traits: ['restless', 'curious'], humor: 'dry' })
    p = ProfileOps.rate(p, 'I ship on Fridays', 1)
    p = ProfileOps.rate(p, 'I love meetings', -1)
    const persona = buildDoublePersona(p)
    expect(persona).toContain('Noah')
    expect(persona).toContain('restless, curious')
    expect(persona).toContain('I ship on Fridays')
    expect(persona).toContain('NOT them')
    expect(doubleName(p)).toBe('Noah II')
    expect(buildDoubleAgent(p).systemPrompt).toMatch(/###/)
    expect(profileCompleteness(p)).toBeGreaterThan(profileCompleteness(emptyProfile()))
  })
})

describe('ViewerHub', () => {
  it('persists updates and forgets everything', async () => {
    const store = new MemoryProfileStore()
    const hub = new ViewerHub(store, stubSenses)
    await hub.whenReady()
    await hub.update((p) => ProfileOps.setName(p, 'Ada'))
    expect((await store.load())?.name).toBe('Ada')
    await store.putTensor('t', new ArrayBuffer(4))
    await hub.rememberWords() // nothing said yet: no tensor
    expect(hub.getProfile().neural.tensors).toEqual([])
    await hub.update((p) => ProfileOps.addQuote(p, 'hello'))
    await hub.rememberWords()
    const [ref] = hub.getProfile().neural.tensors
    expect(await store.getTensor(ref.key)).not.toBeNull()
    await hub.forget()
    expect(hub.getProfile().neural.tensors).toEqual([])
    expect(await store.getTensor(ref.key)).toBeNull()
    expect(hub.getProfile().name).toBe('')
    expect(await store.load()).toBeNull()
    expect(await store.getTensor('t')).toBeNull()
  })
  it('loads a saved profile on start', async () => {
    const store = new MemoryProfileStore()
    await store.save(ProfileOps.setName(emptyProfile(), 'Returning'))
    const hub = new ViewerHub(store, stubSenses)
    await hub.whenReady()
    expect(hub.getProfile().name).toBe('Returning')
  })
})

describe('Uno Secundo mode', () => {
  it('parses ratings', () => {
    expect(parseRating("that's me!")).toBe(1)
    expect(parseRating('+1')).toBe(1)
    expect(parseRating('not me')).toBe(-1)
    expect(parseRating('nope.')).toBe(-1)
    expect(parseRating('I like turtles')).toBeNull()
  })
  it('shortens the interview for returning viewers', () => {
    expect(interviewLength(emptyProfile())).toBe(INTERVIEW_QUESTIONS.length)
    let p = ProfileOps.setName(emptyProfile(), 'R')
    for (let i = 0; i < 10; i++) p = ProfileOps.addFact(ProfileOps.addQuote(p, `q${i}`), `f${i}`)
    p = ProfileOps.setPersonality(p, { traits: ['a'] })
    expect(interviewLength(p)).toBeLessThan(INTERVIEW_QUESTIONS.length)
  })
  it('is registered as an interactive mode', () => {
    const m = getMode('uno_secundo')
    expect(m?.title).toBe('Uno Secundo')
    expect(m?.category).toBe('interactive')
  })
})
