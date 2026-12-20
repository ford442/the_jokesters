import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTraceCtx } from './helpers/modeTrace'
import type { PersonalityBackend } from '../../src/personality/personalityRecordStore'

interface Call {
  agent: string
  prompt: string
  hidden?: string
}
const hoisted = vi.hoisted(() => ({ calls: [] as Call[] }))
vi.mock('../../src/comedy/comedyModeHelpers', () => ({
  chatForAgentWithComedy: async (
    _ctx: unknown,
    agent: string,
    prompt: string,
    onSpeak: (s: string) => Promise<void>,
    options?: { chatOptions?: { hiddenInstruction?: string } },
  ) => {
    hoisted.calls.push({ agent, prompt, hidden: options?.chatOptions?.hiddenInstruction })
    await onSpeak('ok')
    return 'ok'
  },
}))

import { runUserImpersonationLoop } from '../../src/Director/modes/ImpersonationMode'

function fakeMemory(local = new Map<string, string>(), profile = 'default') {
  const cloudWrites: string[] = []
  const backend: PersonalityBackend = {
    save: (k, d) => void local.set(k, JSON.stringify(d)),
    load: <T,>(k: string) => (local.has(k) ? (JSON.parse(local.get(k)!) as T) : null),
    remove: (k) => void local.delete(k),
    enqueueCloud: async (f) => void cloudWrites.push(f),
    loadCloud: async () => null,
  }
  return { memory: { personalityBackend: () => backend, getCurrentProfile: () => profile }, local, cloudWrites }
}

const LINES = [
  'honestly like... no way!!',
  'like honestly no way that worked lol',
  'ok but honestly?? no way.',
  'like you know, no way',
]

afterEach(() => {
  hoisted.calls = []
  vi.restoreAllMocks()
})

async function run(inputs: string[], mem: ReturnType<typeof fakeMemory>, name?: string) {
  const t = createTraceCtx({ inputs, rolls: [0.9] })
  ;(t.ctx as { memoryManager: unknown }).memoryManager = mem.memory
  try {
    await runUserImpersonationLoop({ type: 'user_impersonation', title: 't', description: '', config: name ? { impersonationName: name } : {} }, t.ctx)
  } finally {
    t.restore()
  }
  return t
}

describe('user impersonation mode', () => {
  it('calibrates first, then impersonates with the learned style as a hidden instruction', async () => {
    const mem = fakeMemory()
    await run(LINES, mem, 'Sam')

    // Line 1 → still calibrating (Scientist); from line 2 the Comedian impersonates.
    expect(hoisted.calls[0].agent).toBe('scientist')
    expect(hoisted.calls[1]).toMatchObject({ agent: 'scientist' })
    expect(hoisted.calls[1].prompt).toMatch(/calibrating/i)
    const impressions = hoisted.calls.filter((c) => c.agent === 'comedian')
    expect(impressions).toHaveLength(3)
    for (const c of impressions) {
      expect(c.prompt).toContain('AS Sam')
      expect(c.hidden).toContain('"honestly"')
    }
    // Judge plays when the roll clears 0.35; brain scan every third round.
    expect(hoisted.calls.some((c) => c.agent === 'philosopher')).toBe(true)
    expect(hoisted.calls.some((c) => c.prompt.includes('BRAIN SCAN') && /seed [0-9a-f]{8}/.test(c.prompt))).toBe(true)
  })

  it('saves the user record and reads it back next session', async () => {
    const mem = fakeMemory()
    await run(LINES, mem, 'Sam')
    const saved = JSON.parse(mem.local.get('personality-user-default')!)
    expect(saved.format).toBe('personality-record')
    expect(saved.kind).toBe('user')
    expect(saved.style.sampleCount).toBe(4)
    expect(mem.cloudWrites).toContain('profile/personalities/user-default.json')

    hoisted.calls = []
    await run(['one more honestly'], mem, 'Sam')
    // Known user: the opener cites the stored scan, and the very first line is already impersonated.
    expect(hoisted.calls[0].prompt).toMatch(/welcome sam back/i)
    expect(hoisted.calls[1].agent).toBe('comedian')
    const again = JSON.parse(mem.local.get('personality-user-default')!)
    expect(again.style.sampleCount).toBe(5)
    expect(again.createdAt).toBe(saved.createdAt)
  })

  it('runs without a memory manager (nothing persisted)', async () => {
    const t = createTraceCtx({ inputs: LINES.slice(0, 2), rolls: [0.1] })
    try {
      await runUserImpersonationLoop({ type: 'user_impersonation', title: 't', description: '' }, t.ctx)
    } finally {
      t.restore()
    }
    expect(hoisted.calls.filter((c) => c.agent === 'comedian')).toHaveLength(1)
    expect(hoisted.calls[0].prompt).toContain('the user')
  })
})
