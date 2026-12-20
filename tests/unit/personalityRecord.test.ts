import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  STYLE_AXES,
  emptyStyle,
  extractStyleFeatures,
  mergeStyleFeatures,
  styleEmbedding,
} from '../../src/personality/styleFeatures'
import {
  BRAIN_VIZ_PROFILES,
  NEUROMODULATORS,
  PROFILE_LIMITS,
  TENSOR_DIM,
  blendProfile,
  buildSeedVolume,
  neuromodulatorMixFromEmbedding,
  regionWeightsFromEmbedding,
} from '../../src/personality/brainSeed'
import {
  brainSummary,
  buildPersonalityRecord,
  parsePersonalityRecord,
  personalityVolume,
  styleInstruction,
  updatePersonalityRecord,
  validatePersonalityRecord,
} from '../../src/personality/personalityRecord'
import { personalitySchemaJson } from '../../src/personality/personalityJsonSchema'
import { PersonalityRecordStore, personalityCloudPath, type PersonalityBackend } from '../../src/personality/personalityRecordStore'

const CHATTY = [
  'omg honestly this is SO good!!! like, you know, the best thing ever 🎉',
  'honestly i mean... no way. like, NO WAY that happened!',
  'no way that happened, honestly like the pizza was 12 dollars!!',
  'like you know what? honestly no way.',
]
const FORMAL = [
  'I would contend that the committee has misunderstood the underlying requirements of the proposal.',
  'Furthermore, the documentation demonstrates considerable inconsistencies regarding implementation.',
  'Consequently, I recommend a comprehensive reevaluation before proceeding with deployment.',
]

describe('style features', () => {
  it('captures mannerisms from chat lines', () => {
    const s = extractStyleFeatures(CHATTY)
    expect(s.sampleCount).toBe(4)
    expect(s.exclamationRate).toBeGreaterThan(0.3)
    expect(s.lowercaseRate).toBeGreaterThanOrEqual(0.5)
    expect(s.emojiRate).toBeGreaterThan(0)
    expect(s.shoutRate).toBeGreaterThan(0)
    expect(s.fillers.map((f) => f.text)).toEqual(expect.arrayContaining(['honestly', 'like', 'you know']))
    expect(s.catchphrases.map((c) => c.text)).toContain('no way')
  })

  it('tells a terse chatty writer from a formal one', () => {
    const chatty = extractStyleFeatures(CHATTY)
    const formal = extractStyleFeatures(FORMAL)
    expect(formal.avgSentenceWords).toBeGreaterThan(chatty.avgSentenceWords)
    expect(formal.avgWordLength).toBeGreaterThan(chatty.avgWordLength)
    expect(formal.fillerRate).toBe(0)
  })

  it('ignores blank lines and returns an empty style for no input', () => {
    expect(extractStyleFeatures(['', '   '])).toEqual(emptyStyle())
  })

  it('merging two batches matches analysing them together (rates and counts)', () => {
    const a = extractStyleFeatures(CHATTY.slice(0, 2))
    const b = extractStyleFeatures(CHATTY.slice(2))
    const merged = mergeStyleFeatures(a, b)
    const whole = extractStyleFeatures(CHATTY)
    expect(merged.sampleCount).toBe(whole.sampleCount)
    expect(merged.wordCount).toBe(whole.wordCount)
    expect(merged.sentenceCount).toBe(whole.sentenceCount)
    for (const k of ['avgSentenceWords', 'questionRate', 'exclamationRate', 'ellipsisRate', 'emojiRate', 'fillerRate', 'sentenceWordsStdev'] as const) {
      expect(merged[k]).toBeCloseTo(whole[k], 1)
    }
    expect(mergeStyleFeatures(emptyStyle(), a)).toBe(a)
  })

  it('embedding has one bounded value per axis', () => {
    for (const lines of [CHATTY, FORMAL, ['a'], []]) {
      const e = styleEmbedding(extractStyleFeatures(lines))
      expect(e).toHaveLength(STYLE_AXES.length)
      for (const v of e) expect(v).toBeGreaterThanOrEqual(0), expect(v).toBeLessThanOrEqual(1)
    }
  })
})

describe('brain seed', () => {
  it('neuromodulator mix sums to ~1 and favours dopamine for excitable text', () => {
    const mix = neuromodulatorMixFromEmbedding(styleEmbedding(extractStyleFeatures(CHATTY)))
    const total = NEUROMODULATORS.reduce((a, k) => a + mix[k], 0)
    expect(total).toBeCloseTo(1, 2)
    const formal = neuromodulatorMixFromEmbedding(styleEmbedding(extractStyleFeatures(FORMAL)))
    expect(mix.dopamine).toBeGreaterThan(formal.dopamine)
    expect(formal.acetylcholine).toBeGreaterThan(mix.acetylcholine)
  })

  it('a pure modulator reproduces the brain_viz profile (retention offset aside)', () => {
    const flat = { frontal: 0.5, occipital: 0.5, temporal: 0.5, parietal: 0.5 }
    const p = blendProfile('x', { dopamine: 0, serotonin: 1, acetylcholine: 0, gaba: 0 }, flat)
    const { name: _n, ...expected } = BRAIN_VIZ_PROFILES.serotonin
    const { name: _m, ...got } = p
    expect(got).toEqual(expected)
  })

  it('profiles always stay inside the brain_viz slider ranges', () => {
    for (const regions of [
      { frontal: 0, occipital: 0, temporal: 0, parietal: 0 },
      { frontal: 1, occipital: 1, temporal: 1, parietal: 1 },
    ]) {
      for (const k of NEUROMODULATORS) {
        const mix = { dopamine: 0, serotonin: 0, acetylcholine: 0, gaba: 0, [k]: 1 }
        const p = blendProfile('x', mix, regions)
        expect(p.decayRate).toBeGreaterThanOrEqual(PROFILE_LIMITS.decayRate[0])
        expect(p.decayRate).toBeLessThanOrEqual(PROFILE_LIMITS.decayRate[1])
        for (const v of Object.values(p.retentionBias)) {
          expect(v).toBeGreaterThanOrEqual(PROFILE_LIMITS.retentionBias[0])
          expect(v).toBeLessThanOrEqual(PROFILE_LIMITS.retentionBias[1])
        }
      }
    }
  })

  it('volume is dim³, deterministic, empty at the corners and follows brain_viz lobes', () => {
    const regions = { frontal: 1, occipital: 0, temporal: 0, parietal: 0 }
    const v = buildSeedVolume(1234, regions)
    expect(v).toHaveLength(TENSOR_DIM ** 3)
    expect(buildSeedVolume(1234, regions)).toEqual(v)
    expect(buildSeedVolume(99, regions)).not.toEqual(v)
    const idx = (x: number, y: number, z: number) => z * TENSOR_DIM * TENSOR_DIM + y * TENSOR_DIM + x
    expect(v[idx(0, 0, 0)]).toBe(0)
    // +z is frontal in brain_viz (wz > 0.5), -z occipital.
    expect(v[idx(16, 16, 24)]).toBeGreaterThan(100)
    expect(v[idx(16, 16, 7)]).toBe(0)
  })

  it('region weights are bounded', () => {
    const r = regionWeightsFromEmbedding(styleEmbedding(extractStyleFeatures(CHATTY)))
    for (const v of Object.values(r)) expect(v).toBeGreaterThanOrEqual(0), expect(v).toBeLessThanOrEqual(1)
  })
})

describe('personality record', () => {
  const base = { id: 'user-default', kind: 'user' as const, name: 'Sam', now: 1_700_000_000_000 }

  it('builds a valid record and round-trips through JSON', () => {
    const r = buildPersonalityRecord({ ...base, style: extractStyleFeatures(CHATTY) })
    expect(validatePersonalityRecord(r).ok).toBe(true)
    const back = parsePersonalityRecord(JSON.stringify(r))
    expect(back.ok).toBe(true)
    expect(back.record).toEqual(r)
    expect(r.brain.tensor.volume).toBeUndefined()
    expect(personalityVolume(r)).toEqual(buildSeedVolume(r.brain.tensor.seed, r.brain.regions))
  })

  it('baked volumes validate and decode to the same bytes', () => {
    const r = buildPersonalityRecord({ ...base, style: extractStyleFeatures(CHATTY), bakeVolume: true })
    expect(validatePersonalityRecord(r).ok).toBe(true)
    expect(personalityVolume(r)).toEqual(buildSeedVolume(r.brain.tensor.seed, r.brain.regions))
    const broken = structuredClone(r)
    broken.brain.tensor.volume!.data = 'AAAA'
    expect(validatePersonalityRecord(broken).ok).toBe(false)
  })

  it('rejects malformed and out-of-range data', () => {
    const r = buildPersonalityRecord({ ...base, style: extractStyleFeatures(CHATTY) })
    expect(parsePersonalityRecord('{').ok).toBe(false)
    expect(validatePersonalityRecord({ ...r, format: 'nope' }).ok).toBe(false)
    expect(validatePersonalityRecord({ ...r, embedding: [2] }).ok).toBe(false)
    const hot = structuredClone(r)
    hot.brain.profile.decayRate = 1.5
    expect(validatePersonalityRecord(hot).ok).toBe(false)
  })

  it('updates merge across sessions and keep createdAt', () => {
    const first = updatePersonalityRecord(null, CHATTY.slice(0, 2), { ...base, now: 1 })
    const second = updatePersonalityRecord(first, CHATTY.slice(2), { ...base, now: 2 })
    expect(second.createdAt).toBe(1)
    expect(second.updatedAt).toBe(2)
    expect(second.style.sampleCount).toBe(4)
  })

  it('style instruction lists standout mannerisms, and nothing before there is enough data', () => {
    const r = buildPersonalityRecord({ ...base, style: extractStyleFeatures(CHATTY) })
    const text = styleInstruction(r)!
    expect(text).toContain('Sam')
    expect(text).toContain('"honestly"')
    expect(text).toContain('"no way"')
    expect(text).toMatch(/exclamation/)
    expect(text.length).toBeLessThan(600)
    expect(styleInstruction(buildPersonalityRecord({ ...base, style: extractStyleFeatures(['hi']) }))).toBeNull()
    expect(brainSummary(r)).toMatch(/lobe \d+%, \w+ \d+%, seed [0-9a-f]{8}/)
  })

  it('committed JSON Schema matches the zod schema (run scripts/generate-personality-schema.ts)', () => {
    const committed = readFileSync(new URL('../../docs/schemas/personality-record.v1.schema.json', import.meta.url), 'utf8')
    expect(committed).toBe(personalitySchemaJson())
  })
})

function memoryBackend(cloud: Map<string, string> = new Map(), withCreds = true) {
  const local = new Map<string, string>()
  const backend: PersonalityBackend = {
    save: (k, d) => void local.set(k, JSON.stringify(d)),
    load: <T,>(k: string) => (local.has(k) ? (JSON.parse(local.get(k)!) as T) : null),
    remove: (k) => void local.delete(k),
    enqueueCloud: async (f, c) => void (withCreds && cloud.set(f, c)),
    loadCloud: async (f) => (withCreds ? cloud.get(f) ?? null : null),
  }
  return { backend, local, cloud }
}

describe('PersonalityRecordStore', () => {
  const rec = (id: string, name: string, now: number) =>
    buildPersonalityRecord({ id, kind: 'agent', name, style: extractStyleFeatures(FORMAL), now })

  it('saves, lists (newest first), loads and removes', async () => {
    const { backend, cloud } = memoryBackend()
    const store = new PersonalityRecordStore(backend)
    await store.save(rec('a', 'Alpha', 1))
    await store.save(rec('b', 'Beta', 2))
    await store.save(rec('a', 'Alpha 2', 3))
    expect(store.list().map((e) => [e.id, e.name])).toEqual([['a', 'Alpha 2'], ['b', 'Beta']])
    expect((await store.load('a'))?.name).toBe('Alpha 2')
    expect(cloud.has(personalityCloudPath('a'))).toBe(true)
    store.remove('a')
    expect(store.list().map((e) => e.id)).toEqual(['b'])
  })

  it('falls back to the cloud copy and caches it; ignores invalid cloud data', async () => {
    const cloud = new Map([[personalityCloudPath('c'), JSON.stringify(rec('c', 'Cloudy', 5))], [personalityCloudPath('bad'), '{"format":"x"}']])
    const { backend, local } = memoryBackend(cloud)
    const store = new PersonalityRecordStore(backend)
    expect((await store.load('c'))?.name).toBe('Cloudy')
    expect(local.has('personality-c')).toBe(true)
    expect(await store.load('bad')).toBeNull()
    expect(await store.load('missing')).toBeNull()
  })

  it('refuses to save an invalid record', async () => {
    const store = new PersonalityRecordStore(memoryBackend().backend)
    await expect(store.save({ ...rec('z', 'Z', 1), id: 'NOT VALID' })).rejects.toThrow(/Invalid personality record/)
  })
})
