import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { estimatePitchHz, shiftPitch } from '../../src/audio/pitch'
import { SpeechQueue } from '../../src/audio/SpeechQueue'
import { setVoiceFx, setVoiceOverride, voiceFor, voiceFxFor } from '../../src/audio/voiceMap'
import { VOICE_CONVERTER_URL, VOICE_PRINT, VOICE_PRINT_MODEL_URL, VOICE_PRINT_SOURCE } from '../../src/viewer/cloning/cloningModels'
import { SPEC_BINS, spectrogram, transpose } from '../../src/viewer/cloning/spectrogram'
import type { Cloner } from '../../src/viewer/cloning/VoiceCloner'
import { MemoryProfileStore } from '../../src/viewer/profileStore'
import { ProfileOps, UNO_SECUNDO_AGENT_ID as DOUBLE } from '../../src/viewer/unoSecundoProfile'
import { ViewerHub } from '../../src/viewer/ViewerHub'
import { matchVoice, medianPitchHz, speakingRate, styleForPitch } from '../../src/viewer/voicePitch'
import { VPS_STORAGE_URL } from '../../src/utils/vpsStorageUrl'

const RATE = 16000

/** [frame, bin, magnitude] */
const REFERENCE = [[0, 10, 2.0259], [0, 40, 0.2047], [9, 10, 36.2425], [9, 200, 0.0109], [18, 11, 41.8307], [18, 512, 0.2484]]

/** Glottal pulses through two resonances (formants), optionally chopped into syllables. */
function vowel(hz: number, seconds: number, syllablesPerSec = 0): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE))
  const state = [[0, 0], [0, 0]]
  const formants = [[600, 80], [1500, 100]].map(([f, bw]) => {
    const r = Math.exp((-Math.PI * bw) / RATE)
    return [2 * r * Math.cos((2 * Math.PI * f) / RATE), -r * r]
  })
  let phase = 0
  for (let i = 0; i < out.length; i++) {
    phase += hz / RATE
    let v = 0
    if (phase >= 1) { phase -= 1; v = 1 }
    formants.forEach(([a, b], k) => {
      const y = v + a * state[k][0] + b * state[k][1]
      state[k] = [y, state[k][0]]
      v = y
    })
    const loud = syllablesPerSec ? 0.05 + 0.95 * Math.sin((Math.PI * syllablesPerSec * i) / RATE) ** 2 : 1
    out[i] = 0.02 * v * loud
  }
  return out
}

/** Energy around `hz`, relative to the whole signal. */
function band(x: Float32Array, hz: number, width: number): number {
  let total = 0
  for (const v of x) total += v * v
  let sum = 0
  for (let f = hz - width; f <= hz + width; f += 20) {
    let re = 0
    let im = 0
    for (let i = 0; i < x.length; i++) {
      re += x[i] * Math.cos((2 * Math.PI * f * i) / RATE)
      im += x[i] * Math.sin((2 * Math.PI * f * i) / RATE)
    }
    sum += re * re + im * im
  }
  return sum / total / x.length
}

describe('measuring a voice', () => {
  it('finds the pitch and ignores silence and noise', () => {
    for (const hz of [90, 150, 220, 300]) expect(medianPitchHz(vowel(hz, 1), RATE)! / hz).toBeCloseTo(1, 1)
    expect(estimatePitchHz(new Float32Array(800), RATE)).toBeNull()
    let seed = 1
    const noise = Float32Array.from({ length: RATE }, () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.4)
    expect(medianPitchHz(noise, RATE)).toBeNull()
  })
  it('counts syllables per second', () => {
    expect(speakingRate(vowel(140, 4, 3), RATE)! / 3).toBeCloseTo(1, 0)
    expect(speakingRate(vowel(140, 4, 6), RATE)! / speakingRate(vowel(140, 4, 3), RATE)!).toBeCloseTo(2, 0)
    expect(speakingRate(new Float32Array(RATE * 2), RATE)).toBeNull()
  })
  it('picks the style whose own voice is nearest', () => {
    // Measured on the hosted weights: M2 90 Hz, M1 124 Hz, F1 174 Hz, F2 219 Hz.
    expect([85, 130, 180, 250].map(styleForPitch)).toEqual(['M2', 'M1', 'F1', 'F2'])
    expect(styleForPitch(null)).toBeNull()
  })
  it('matches pitch and speed within limits', () => {
    expect(matchVoice({})).toBeNull()
    expect(matchVoice({ pitchHz: 174 })).toEqual({ style: 'F1', pitch: 1, speed: 1 })
    const quick = matchVoice({ pitchHz: 190, rate: 4.6 })!
    expect(quick.pitch).toBeCloseTo(190 / 174)
    expect(quick.speed).toBeGreaterThan(1.05)
    expect(matchVoice({ pitchHz: 390, rate: 50 })).toEqual({ style: 'F2', pitch: 1.25, speed: 1.2 })
  })
})

describe('shiftPitch', () => {
  it('moves the pitch but neither the formants nor the length', () => {
    const voice = vowel(150, 1)
    for (const ratio of [0.8, 1.25]) {
      const shifted = shiftPitch(voice, RATE, ratio)
      expect(shifted).toHaveLength(voice.length)
      expect(medianPitchHz(shifted, RATE)! / (150 * ratio)).toBeCloseTo(1, 1)
      // Resampling would move the 600 Hz formant to 480 or 750 Hz.
      expect(band(shifted, 600, 80)).toBeGreaterThan(2 * band(shifted, ratio < 1 ? 420 : 780, 80))
    }
  })
  it('leaves silence alone', () => {
    const silence = new Float32Array(4000)
    expect(shiftPitch(silence, RATE, 1.2)).toBe(silence)
    expect(shiftPitch(new Float32Array(0), RATE, 1.2)).toHaveLength(0)
  })
})

describe('converter input', () => {
  it('matches the reference pipeline (values from numpy)', () => {
    const n = 5000
    const pcm = Float32Array.from({ length: n }, (_, i) =>
      (i / n) * (0.3 * Math.sin((2 * Math.PI * 220 * i) / 22050) + 0.1 * Math.sin((2 * Math.PI * (500 + i) * i) / 22050)))
    const { data, frames } = spectrogram(pcm)
    expect(frames).toBe(19)
    for (const [f, k, v] of REFERENCE) expect(data[f * SPEC_BINS + k]).toBeCloseTo(v, 2)
    expect(() => spectrogram(new Float32Array(100))).toThrow(/too short/)
  })
  it('transposes', () => {
    expect([...transpose(new Float32Array([1, 2, 3, 4, 5, 6]), 2, 3)]).toEqual([1, 4, 2, 5, 3, 6])
  })
  it('comes with models from the storage host and a worker Vite can bundle', () => {
    for (const url of [VOICE_PRINT_MODEL_URL, VOICE_CONVERTER_URL]) expect(url.startsWith(`${VPS_STORAGE_URL}/`)).toBe(true)
    const read = (f: string) => fs.readFileSync(path.join(__dirname, '../../src/viewer', f), 'utf8')
    expect(read('cloning/VoiceCloner.ts')).toMatch(/new Worker\(\s*new URL\('\.\/clone\.worker\.ts', import\.meta\.url\)/)
    expect(read('DoubleVoice.ts')).not.toMatch(/^import (?!type ).*VoiceCloner/m)
  })
})

describe('the double speaking', () => {
  const LINE = new Float32Array([0.1, 0.2])
  const CLONED = new Float32Array([0.9])

  function fakeCloner() {
    return {
      load: vi.fn(async () => {}),
      print: vi.fn(async (_sample: Blob) => new Float32Array([1, 2])),
      convert: vi.fn(async (_audio: Float32Array, _rate: number, _target: Float32Array) => ({ audioData: CLONED, sampleRate: 22050 })),
      dispose: vi.fn(),
    } satisfies Cloner
  }

  async function setUp(opts: { supported?: boolean; load?: () => Promise<Cloner> } = {}) {
    const store = new MemoryProfileStore()
    const cloner = fakeCloner()
    const load = vi.fn(opts.load ?? (async () => cloner))
    const heard = { pitchHz: 190 as number | null, rate: 3.6 as number | null }
    let clock = 0
    vi.spyOn(Date, 'now').mockImplementation(() => ++clock)
    const senses = { latestImage: () => null, recordVoiceSample: async () => ({ blob: new Blob(['x']), ...heard }), dispose: () => {} }
    const hub = new ViewerHub(store, senses as never, undefined, load, () => opts.supported ?? true)
    await hub.whenReady()
    const synthesize = vi.fn(async (_text: string, _agent?: string, _o?: { speed?: number }) => ({ audioData: LINE, sampleRate: 44100 }))
    const node = { gain: { value: 1 }, connect() {}, disconnect() {} }
    vi.stubGlobal('AudioContext', class { destination = {}; createGain() { return node } })
    const queue = new SpeechQueue({ init: async () => {}, synthesize })
    const say = (text: string) => queue.synthesizeOrTakeCached(text, DOUBLE, { speed: 1 })
    return { hub, store, cloner, load, heard, synthesize, queue, say }
  }

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    setVoiceFx(DOUBLE, null)
    setVoiceOverride(DOUBLE, null)
  })

  it('tunes the nearest style, for the double only', async () => {
    const t = await setUp({ supported: false })
    await t.hub.captureVoice(1)
    expect(voiceFor(DOUBLE)).toBe('F1')
    const { speed, pitch } = voiceFxFor(DOUBLE)!
    expect(pitch).toBeCloseTo(190 / 174)
    await t.say('hi')
    expect(t.synthesize).toHaveBeenLastCalledWith('hi', DOUBLE, { speed })
    await t.queue.synthesizeOrTakeCached('hi', 'comedian', { speed: 1.5 })
    expect(t.synthesize).toHaveBeenLastCalledWith('hi', 'comedian', { speed: 1.5 })
    expect(t.load).not.toHaveBeenCalled()
  })

  it('clones while held, stores the voice print, and frees the models afterwards', async () => {
    const t = await setUp()
    await t.hub.captureVoice(1)
    expect(t.load).not.toHaveBeenCalled()
    const release = t.hub.doubleVoice.hold()
    expect(await t.hub.doubleVoice.ready()).toBe(true)
    expect((await t.say('hi'))).toMatchObject({ audioData: CLONED, sampleRate: 22050 })
    expect(t.cloner.convert).toHaveBeenCalledWith(LINE, 44100, new Float32Array([1, 2]))
    expect((await t.store.load())!.neural.tensors).toMatchObject([{ name: VOICE_PRINT, source: VOICE_PRINT_SOURCE, shape: [2] }])
    release()
    release()
    await vi.waitFor(() => expect(t.cloner.dispose).toHaveBeenCalledTimes(1))
    expect(voiceFxFor(DOUBLE)!.convert).toBeUndefined()
    // The stored print is reused next time.
    t.hub.doubleVoice.hold()
    expect(await t.hub.doubleVoice.ready()).toBe(true)
    expect(t.cloner.print).toHaveBeenCalledTimes(1)
  })

  it('speaks in the tuned style when the models are missing, without asking for them again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t = await setUp({ load: async () => { throw new Error('HTTP 404') } })
    await t.hub.captureVoice(1)
    t.hub.doubleVoice.hold()
    expect(await t.hub.doubleVoice.ready()).toBe(false)
    await t.hub.update((p) => ProfileOps.addQuote(p, 'hello'))
    expect((await t.say('hi')).audioData).toBe(LINE) // too short to shift
    expect(t.load).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('drops back to the tuned style when a conversion fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t = await setUp()
    await t.hub.captureVoice(1)
    t.hub.doubleVoice.hold()
    await t.hub.doubleVoice.ready()
    t.cloner.convert.mockRejectedValueOnce(new Error('out of memory'))
    expect((await t.say('one')).audioData).toBe(LINE)
    expect((await t.say('two')).audioData).toBe(LINE)
    expect(t.cloner.convert).toHaveBeenCalledTimes(1)
  })

  it('gives up on a converter that cannot keep up, but not because lines queue', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t = await setUp()
    await t.hub.captureVoice(1)
    t.hub.doubleVoice.hold()
    await t.hub.doubleVoice.ready()
    vi.useFakeTimers()
    const takes = (ms: number) => () => new Promise<{ audioData: Float32Array<ArrayBuffer>; sampleRate: number }>((r) => setTimeout(() => r({ audioData: CLONED, sampleRate: 22050 }), ms))
    t.cloner.convert.mockImplementation(takes(1500))
    const lines = Promise.all(['a', 'b', 'c'].map(t.say))
    await vi.advanceTimersByTimeAsync(5000)
    expect((await lines).map((l) => l.audioData)).toEqual([CLONED, CLONED, CLONED])
    t.cloner.convert.mockImplementation(takes(60_000))
    const slow = t.say('d')
    await vi.advanceTimersByTimeAsync(2500)
    expect((await slow).audioData).toBe(LINE)
  })

  it('replaces the old sample on a re-record, and keeps it when nothing was heard', async () => {
    const t = await setUp()
    const first = (await t.hub.captureVoice(1))!
    t.hub.doubleVoice.hold()
    await t.hub.doubleVoice.ready()
    t.heard.pitchHz = null
    expect(await t.hub.captureVoice(1)).toBeNull()
    expect(t.hub.getProfile().voice).toEqual(first)
    t.heard.pitchHz = 100
    const second = (await t.hub.captureVoice(1))!
    expect(await t.store.getBlob(first.sampleKey!)).toBeNull()
    expect(await t.store.getBlob(second.sampleKey!)).not.toBeNull()
    expect(voiceFor(DOUBLE)).toBe('M2')
    expect(await t.hub.doubleVoice.ready()).toBe(true)
    expect(t.cloner.print).toHaveBeenCalledTimes(2)
  })

  it('does not lend the saved voice to a guest, and gives it back', async () => {
    const t = await setUp()
    await t.hub.captureVoice(1)
    t.hub.doubleVoice.hold()
    await t.hub.doubleVoice.ready()
    const leave = t.hub.startGuest()
    expect(voiceFxFor(DOUBLE)).toBeUndefined()
    leave()
    expect(await t.hub.doubleVoice.ready()).toBe(true)
    await t.hub.forget()
    expect(voiceFxFor(DOUBLE)).toBeUndefined()
    expect(await t.store.getTensor(VOICE_PRINT)).toBeNull()
  })
})
