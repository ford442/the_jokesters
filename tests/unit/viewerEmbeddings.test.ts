import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SemanticSearch, TEXT_EMBEDDING_DIM } from '../../src/utils/SemanticSearch'
import { runUnoSecundoLoop, parseSamePerson } from '../../src/Director/modes/UnoSecundoMode'
import {
  cosineSimilarity,
  FACE_DETECTOR_URL,
  FACE_EMBEDDING,
  FACE_RECOGNIZER_URL,
  FACE_SOURCE,
  PERSONA_EMBEDDING,
  SPEAKER_MODEL_URL,
  VOICE_EMBEDDING,
  VOICE_SOURCE,
} from '../../src/viewer/embeddings/embeddingModels'
import { alignFace, DETECTOR_SIZE, DETECTOR_STRIDES, FACE_SIZE, pickMainFace } from '../../src/viewer/embeddings/faceGeometry'
import { fbank } from '../../src/viewer/embeddings/fbank'
import type { Embedder } from '../../src/viewer/embeddings/ViewerEmbedder'
import { pickRelevant } from '../../src/viewer/personaRetrieval'
import { MemoryProfileStore } from '../../src/viewer/profileStore'
import { buildDoublePersona, emptyProfile, PROFILE_VERSION, ProfileOps, type UnoSecundoProfile } from '../../src/viewer/unoSecundoProfile'
import { PERSONA_SOURCE, ViewerHub } from '../../src/viewer/ViewerHub'
import { VPS_STORAGE_URL } from '../../src/utils/vpsStorageUrl'
import { createTraceCtx } from './helpers/modeTrace'

const hoisted = vi.hoisted(() => ({ impl: null as unknown as (...args: unknown[]) => Promise<string | null> }))
vi.mock('../../src/comedy/comedyModeHelpers', async (orig) => ({
  ...(await orig<object>()),
  chatForAgentWithComedy: (...args: unknown[]) => hoisted.impl(...args),
}))

const ADA = 'data:image/jpeg;ada'
const ADA_LATER = 'data:image/jpeg;ada-later'
const BOB = 'data:image/jpeg;bob'
const WALL = 'data:image/jpeg;wall'
const FACES: Record<string, number[] | null> = { [ADA]: [1, 0, 0], [ADA_LATER]: [0.9, 0.3, 0], [BOB]: [0, 1, 0], [WALL]: null }

function fakeEmbedder() {
  return {
    embedFace: vi.fn(async (url: string) => (FACES[url] ? new Float32Array(FACES[url]) : null)),
    embedVoice: vi.fn(async (): Promise<Float32Array | null> => new Float32Array([0.5, 0.25])),
    dispose: vi.fn(),
  } satisfies Embedder
}

async function makeHub(opts: { profile?: UnoSecundoProfile; latest?: string; load?: () => Promise<Embedder> } = {}) {
  const store = new MemoryProfileStore()
  if (opts.profile) await store.save(opts.profile)
  const embedder = fakeEmbedder()
  const seen = { latest: opts.latest }
  const senses = {
    latestImage: () => (seen.latest ? { dataUrl: seen.latest, source: 'webcam', at: 1 } : null),
    recordVoiceSample: async () => ({ blob: new Blob(['x']), pitchHz: 140, rate: 4 }),
    dispose: () => {},
  }
  const hub = new ViewerHub(store, senses as never, opts.load ?? (async () => embedder))
  await hub.whenReady()
  return { hub, store, embedder, seen }
}

const ada = () => ProfileOps.addPhoto(ProfileOps.setName(emptyProfile(), 'Ada'), ADA, 'webcam')
const refs = (p: UnoSecundoProfile) => Object.fromEntries(p.neural.tensors.map((t) => [t.name, t]))

afterEach(() => vi.restoreAllMocks())

describe('fbank', () => {
  it('matches the WeSpeaker reference extractor (values from Transformers.js)', () => {
    const n = 3200
    const pcm = Float32Array.from({ length: n }, (_, i) =>
      (i / n) * (0.3 * Math.sin((2 * Math.PI * 220 * i) / 16000) + 0.1 * Math.sin((2 * Math.PI * (500 + i) * i) / 16000)))
    const { data, frames } = fbank(pcm)!
    expect(frames).toBe(18)
    for (const [f, b, v] of [[0, 0, -2.3806], [0, 40, -3.7763], [9, 10, 0.4448], [9, 79, 0.2812], [17, 5, 1.6454], [17, 60, -0.9515]]) {
      expect(data[f * 80 + b]).toBeCloseTo(v, 3)
    }
  })
  it('rejects clips shorter than a frame', () => {
    expect(fbank(new Float32Array(399))).toBeNull()
  })
})

describe('face geometry', () => {
  const rawOutputs = () => {
    const out: Record<string, Float32Array> = {}
    for (const s of DETECTOR_STRIDES) {
      const cells = (DETECTOR_SIZE / s) ** 2
      for (const [k, width] of [['cls', 1], ['obj', 1], ['bbox', 4], ['kps', 10]] as const) out[`${k}_${s}`] = new Float32Array(cells * width)
    }
    return out
  }
  const plant = (out: Record<string, Float32Array>, stride: number, cell: number, score: number, size: number) => {
    out[`cls_${stride}`][cell] = score
    out[`obj_${stride}`][cell] = score
    out[`bbox_${stride}`].set([0, 0, Math.log(size / stride), Math.log(size / stride)], cell * 4)
  }

  it('picks the largest face, then its most confident cell', () => {
    const out = rawOutputs()
    plant(out, 8, 0, 0.99, 20) // small, sharp face in the background
    plant(out, 32, 105, 0.8, 200) // viewer: two neighbouring cells
    plant(out, 32, 106, 0.9, 190)
    const face = pickMainFace(out)!
    expect(face.w).toBeCloseTo(190, 2)
    expect(face.score).toBeCloseTo(0.9)
    expect(face.x + face.w / 2).toBeCloseTo(6 * 32, 2)
  })
  it('returns null without a confident face', () => {
    const out = rawOutputs()
    plant(out, 16, 3, 0.6, 50)
    expect(pickMainFace(out)).toBeNull()
  })
  it('undoes rotation, scale and shift when aligning', () => {
    // Source pixels encode their own position; a 90° turned, 2× enlarged face must map back.
    const size = 400
    const img = { data: new Uint8ClampedArray(size * size * 4), width: size, height: size }
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) img.data.set([x / 2, y / 2, 0, 255], 4 * (y * size + x))
    const target = [38.2946, 51.6963, 73.5318, 51.5014, 56.0252, 71.7366, 41.5493, 92.3655, 70.7299, 92.2041]
    const toSource = (u: number, v: number) => [-2 * v + 300, 2 * u + 40]
    const landmarks = [0, 2, 4, 6, 8].flatMap((k) => toSource(target[k], target[k + 1]))
    const out = alignFace(img, landmarks)
    for (const [u, v] of [[10, 20], [56, 56], [100, 90]]) {
      const [x, y] = toSource(u, v)
      const i = v * FACE_SIZE + u
      expect(Math.abs(out[i] - x / 2)).toBeLessThan(1)
      expect(Math.abs(out[FACE_SIZE * FACE_SIZE + i] - y / 2)).toBeLessThan(1)
    }
  })
})

describe('embedding plumbing', () => {
  it('serves every model from the storage host', () => {
    for (const url of [FACE_DETECTOR_URL, FACE_RECOGNIZER_URL, SPEAKER_MODEL_URL]) expect(url.startsWith(`${VPS_STORAGE_URL}/`)).toBe(true)
  })
  it('constructs the worker the way Vite can bundle, and loads it lazily', () => {
    const read = (f: string) => fs.readFileSync(path.join(__dirname, '../../src/viewer', f), 'utf8')
    expect(read('embeddings/ViewerEmbedder.ts')).toMatch(/new Worker\(\s*new URL\('\.\/embed\.worker\.ts', import\.meta\.url\)/)
    expect(read('ViewerHub.ts')).not.toMatch(/^import (?!type ).*ViewerEmbedder/m)
  })
  it('hashes text into comparable unit vectors', () => {
    const a = SemanticSearch.embed('slow builds ruin my morning')
    expect(a).toHaveLength(TEXT_EMBEDDING_DIM)
    expect(cosineSimilarity(a, SemanticSearch.embed('Slow builds ruin my MORNING!'))).toBeCloseTo(1)
    expect(cosineSimilarity(a, SemanticSearch.embed('slow builds again'))).toBeGreaterThan(cosineSimilarity(a, SemanticSearch.embed('cats like tuna')))
    expect(SemanticSearch.embed('…').every((v) => v === 0)).toBe(true)
  })
})

describe('persona retrieval', () => {
  const quotes = ['my cat hates the vacuum', 'I bake bread on sundays', 'q3', 'q4', 'q5', 'q6']
  it('prefers lines about the topic and fills up with the newest', () => {
    expect(pickRelevant(quotes, 'tell me about your cat', 3)).toEqual(['my cat hates the vacuum', 'q5', 'q6'])
  })
  it('falls back to the newest lines without a topic or a match', () => {
    expect(pickRelevant(quotes, '', 2)).toEqual(['q5', 'q6'])
    expect(pickRelevant(quotes, 'and what about the', 2)).toEqual(['q5', 'q6'])
  })
  it('never echoes the line being answered', () => {
    expect(pickRelevant([...quotes, 'the cat again'], 'the cat again', 1)).toEqual(['my cat hates the vacuum'])
  })
  it('reaches the persona prompt', () => {
    let p = emptyProfile()
    for (const q of quotes) p = ProfileOps.addQuote(p, q)
    expect(buildDoublePersona(p)).not.toContain('vacuum')
    expect(buildDoublePersona(p, 'how is the cat?')).toContain('vacuum')
  })
})

describe('ViewerHub embeddings', () => {
  it('stores face, voice and persona tensors with a source, without a profile version bump', async () => {
    const { hub, store } = await makeHub({ profile: ProfileOps.addFact(ProfileOps.addQuote(ada(), 'hello there'), 'job: pilot') })
    await hub.captureVoice(1)
    await Promise.all([hub.rememberFace(ADA), hub.rememberVoice(), hub.rememberWords()])
    const saved = (await store.load())!
    expect(saved.version).toBe(PROFILE_VERSION)
    const r = refs(saved)
    expect(r[FACE_EMBEDDING]).toMatchObject({ shape: [3], dtype: 'float32', source: FACE_SOURCE })
    expect(r[VOICE_EMBEDDING]).toMatchObject({ shape: [2], dtype: 'float32', source: VOICE_SOURCE })
    expect(r[PERSONA_EMBEDDING]).toMatchObject({ shape: [2, TEXT_EMBEDDING_DIM], dtype: 'float32', source: PERSONA_SOURCE })
    expect([...new Float32Array((await store.getTensor(r[FACE_EMBEDDING].key))!)]).toEqual([1, 0, 0])
    expect((await store.getTensor(r[PERSONA_EMBEDDING].key))!.byteLength).toBe(2 * TEXT_EMBEDDING_DIM * 4)
  })

  it('keeps the tensor ref when an older update is saved after it', async () => {
    const { hub, store } = await makeHub()
    const words = hub.update((p) => ProfileOps.addQuote(p, 'one')).then(() => undefined)
    const tensor = hub.rememberWords()
    const later = hub.update((p) => ProfileOps.addQuote(p, 'two'))
    await Promise.all([words, tensor, later])
    const saved = (await store.load())!
    expect(saved.quotes).toEqual(['one', 'two'])
    expect(refs(saved)[PERSONA_EMBEDDING]).toBeDefined()
  })

  it('re-embeds the voice only after a new sample', async () => {
    const { hub, embedder } = await makeHub()
    await hub.rememberVoice()
    expect(embedder.embedVoice).not.toHaveBeenCalled()
    vi.spyOn(Date, 'now').mockReturnValueOnce(1)
    await hub.captureVoice(1)
    await hub.rememberVoice()
    await hub.rememberVoice()
    expect(embedder.embedVoice).toHaveBeenCalledTimes(1)
    await hub.captureVoice(1)
    expect(refs(hub.getProfile())[VOICE_EMBEDDING]).toBeUndefined()
    await hub.rememberVoice()
    expect(embedder.embedVoice).toHaveBeenCalledTimes(2)
  })

  it('tells a different person apart, and says no when it cannot tell', async () => {
    const { hub } = await makeHub({ profile: ada() })
    // No stored embedding yet: compares with the stored photo.
    expect(await hub.looksLikeSomeoneElse(BOB)).toBe(true)
    await hub.rememberFace(ADA)
    expect(await hub.looksLikeSomeoneElse(BOB)).toBe(true)
    expect(await hub.looksLikeSomeoneElse(ADA_LATER)).toBe(false)
    expect(await hub.looksLikeSomeoneElse(WALL)).toBe(false)
    const fresh = await makeHub()
    expect(await fresh.hub.looksLikeSomeoneElse(BOB)).toBe(false)
  })

  it('does not trust a face embedding from another model version', async () => {
    const { hub, store } = await makeHub({
      profile: ProfileOps.addTensorRef(ada(), { name: FACE_EMBEDDING, key: FACE_EMBEDDING, shape: [3], dtype: 'float32', source: 'old', createdAt: 1 }),
    })
    await store.putTensor(FACE_EMBEDDING, new Float32Array(FACES[BOB]!).buffer)
    expect(await hub.looksLikeSomeoneElse(ADA_LATER)).toBe(false)
    await hub.rememberFace(ADA_LATER)
    expect(refs(hub.getProfile())[FACE_EMBEDDING].source).toBe(FACE_SOURCE)
  })

  it('carries on when the models cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { hub } = await makeHub({ profile: ada(), load: async () => { throw new Error('HTTP 404') } })
    expect(await hub.looksLikeSomeoneElse(BOB)).toBe(false)
    await hub.rememberFace(ADA)
    expect(hub.getProfile().neural.tensors).toEqual([])
    expect(warn).toHaveBeenCalled()
  })

  it('frees the worker when the last holder releases it', async () => {
    const { hub, embedder } = await makeHub()
    const [a, b] = [hub.holdEmbedder(), hub.holdEmbedder()]
    await hub.rememberFace(ADA)
    a()
    a()
    await Promise.resolve()
    expect(embedder.dispose).not.toHaveBeenCalled()
    b()
    await vi.waitFor(() => expect(embedder.dispose).toHaveBeenCalledTimes(1))
  })

  it('"Forget me" wipes stored tensors and drops captures still in flight', async () => {
    const { hub, store, embedder } = await makeHub({ profile: ada() })
    await hub.captureVoice(1)
    await Promise.all([hub.rememberFace(ADA), hub.rememberVoice()])
    let finish!: (v: Float32Array<ArrayBuffer>) => void
    embedder.embedFace.mockReturnValueOnce(new Promise((r) => { finish = r }))
    const inFlight = hub.rememberFace(ADA_LATER, true)
    const recording = hub.captureVoice(1)
    await hub.forget()
    finish(new Float32Array([1, 2, 3]))
    await Promise.all([inFlight, recording])
    expect(hub.getProfile().neural.tensors).toEqual([])
    expect(hub.getProfile().voice).toEqual({})
    expect(await store.load()).toBeNull()
    for (const key of [FACE_EMBEDDING, VOICE_EMBEDDING, PERSONA_EMBEDDING]) expect(await store.getTensor(key)).toBeNull()
  })

  it('keeps a guest out of the saved profile', async () => {
    const { hub, store } = await makeHub({ profile: ada() })
    const leave = hub.startGuest()
    await hub.update((p) => ProfileOps.setName(p, 'Bob'))
    await hub.rememberFace(BOB)
    expect((await store.load())!.name).toBe('Ada')
    expect(await store.getTensor(FACE_EMBEDDING)).toBeNull()
    leave()
    expect(hub.getProfile().name).toBe('Ada')
    const stale = hub.startGuest()
    hub.endGuest()
    hub.startGuest()
    stale() // belongs to an earlier run: must not end the current guest
    expect(hub.getProfile().name).toBe('')
  })
})

describe('returning viewer check', () => {
  it('reads the answer', () => {
    for (const yes of ['yes', "it's me", 'It’s me!', 'new haircut, still me', "I'm Ada"]) expect(parseSamePerson(yes, 'Ada')).toBe(true)
    for (const no of ['no', 'nope, Bob here', "I'm not Ada", 'someone new', "no it's me, Bob"]) expect(parseSamePerson(no, 'Ada')).toBe(false)
    expect(parseSamePerson('what?', 'Ada')).toBeNull()
  })

  async function play(opts: { latest?: string; inputs: string[] }) {
    const made = await makeHub({ profile: ada(), latest: opts.latest })
    const t = createTraceCtx({ inputs: [] })
    const inputs = [...opts.inputs]
    const names: string[] = []
    Object.assign(t.ctx, {
      manager: { supportsImageInput: () => false, setGuestAgent: () => {} },
      waitForInput: async () => {
        names.push(made.hub.getProfile().name)
        const next = inputs.shift()
        if (next === undefined) { t.ctx.stopScene(); return '' }
        if (next.startsWith('📷')) made.seen.latest = next.slice(3)
        return next
      },
    })
    Object.assign(t.ctx.callbacks, { viewer: made.hub, onError: () => {} })
    hoisted.impl = t.recordingChatForAgentWithComedy as never
    await runUnoSecundoLoop({} as never, t.ctx)
    t.restore()
    const asked = t.events.some((e) => e.t === 'msg' && e.message.includes('does not look like Ada'))
    return { ...made, asked, names, prompts: t.events.flatMap((e) => (e.t === 'chat' ? [e.prompt] : [])) }
  }

  it('greets the same person without asking', async () => {
    const r = await play({ latest: ADA_LATER, inputs: [] })
    expect(r.asked).toBe(false)
    expect(r.prompts[0]).toContain('Ada is back')
  })
  it('asks a different person before using the profile, then seats them as a guest', async () => {
    const r = await play({ latest: BOB, inputs: ['no', 'Bob'] })
    expect(r.asked).toBe(true)
    expect(r.prompts.join()).not.toContain('Ada is back')
    expect(r.names).toEqual(['Ada', '', 'Bob'])
    // Scene over: Ada's profile is back, untouched.
    expect(r.hub.getProfile().name).toBe('Ada')
    expect((await r.store.load())!.photos.map((p) => p.dataUrl)).toEqual([ADA])
    expect(r.embedder.dispose).toHaveBeenCalled()
  })
  it('also asks when the photo only arrives after the welcome', async () => {
    const r = await play({ inputs: [`📷 ${BOB}`, 'nope', 'Bob'] })
    expect(r.prompts[0]).toContain('Ada is back')
    expect(r.asked).toBe(true)
    expect(r.names.at(-1)).toBe('Bob')
  })
  it('keeps the profile and re-learns the face when they say it is them', async () => {
    const r = await play({ latest: BOB, inputs: ['yes'] })
    expect(r.names.at(-1)).toBe('Ada')
    expect([...new Float32Array((await r.store.getTensor(FACE_EMBEDDING))!)]).toEqual([0, 1, 0])
  })
  it('does not reuse the profile on an unclear answer', async () => {
    const r = await play({ latest: BOB, inputs: ['what?', 'huh?', 'Bob'] })
    expect(r.names).toEqual(['Ada', 'Ada', '', 'Bob'])
  })
})
