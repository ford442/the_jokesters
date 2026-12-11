import { describe, expect, it, vi } from 'vitest'
import { PrerenderCoordinator } from '../../src/prerender/PrerenderCoordinator'
import type { GroupChatManager } from '../../src/GroupChatManager'
import type { AudioEngine } from '../../src/audio/AudioEngine'
import type { SpeechQueue } from '../../src/audio/SpeechQueue'

interface RawTurn {
  agentId: string
  agentName: string
  response: string
  sentences: string[]
}

function fakeSpeechQueue() {
  return {
    clearPrerendered: vi.fn(),
    prerenderOne: vi.fn(async () => new Float32Array([1])),
    synthesizeOrTakeCached: vi.fn(async () => new Float32Array([1])),
  } as unknown as SpeechQueue
}

function fakeAudioEngine() {
  return {} as unknown as AudioEngine
}

function makeTurn(agentId: string, text: string): RawTurn {
  return { agentId, agentName: agentId, response: text, sentences: [text] }
}

/** Resolves manually — lets a test control exactly when an async op "completes". */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('PrerenderCoordinator', () => {
  it('fillInitial enqueues turns at the default (healthy-VRAM) depth, and takeTurn drains them in order', async () => {
    const turns = [makeTurn('comedian', 'a'), makeTurn('philosopher', 'b'), makeTurn('scientist', 'c')]
    const manager = { prerenderTurns: vi.fn(async () => turns) } as unknown as GroupChatManager
    const speechQueue = fakeSpeechQueue()
    const coordinator = new PrerenderCoordinator(manager, fakeAudioEngine(), speechQueue)

    const n = await coordinator.fillInitial('seed prompt')

    // constructor default depth is computePrerenderDepth(4096) => initialTurns: 3
    expect(n).toBe(3)
    expect(coordinator.getQueueDepth()).toBe(3)
    expect(coordinator.isFilling()).toBe(false)

    expect(coordinator.takeTurn()?.agentId).toBe('comedian')
    expect(coordinator.takeTurn()?.agentId).toBe('philosopher')
    expect(coordinator.takeTurn()?.agentId).toBe('scientist')
    expect(coordinator.takeTurn()).toBeNull()
    expect(coordinator.getQueueDepth()).toBe(0)
  })

  it('discards a fillInitial batch that resolves after cancel() bumped the generation', async () => {
    const pending = deferred<RawTurn[]>()
    const manager = { prerenderTurns: vi.fn(() => pending.promise) } as unknown as GroupChatManager
    const speechQueue = fakeSpeechQueue()
    const coordinator = new PrerenderCoordinator(manager, fakeAudioEngine(), speechQueue)

    const fillPromise = coordinator.fillInitial('seed prompt')
    expect(coordinator.isFilling()).toBe(true)

    // User stops the scene mid-generation: bumps the epoch and clears state.
    coordinator.cancel('user stopped mid-fill')
    expect(coordinator.isFilling()).toBe(false)

    // The stale LLM call finally resolves — it must not resurrect the queue.
    pending.resolve([makeTurn('comedian', 'too late')])

    const n = await fillPromise
    expect(n).toBe(0)
    expect(coordinator.getQueueDepth()).toBe(0)
  })

  it('refillInBackground is a no-op while a refill is already in flight (mutex)', async () => {
    const pending = deferred<RawTurn[]>()
    const prerenderTurns = vi.fn(() => pending.promise)
    const manager = { prerenderTurns } as unknown as GroupChatManager
    const speechQueue = fakeSpeechQueue()
    const coordinator = new PrerenderCoordinator(manager, fakeAudioEngine(), speechQueue)

    coordinator.refillInBackground('continue prompt')
    expect(coordinator.isFilling()).toBe(true)

    // A second refill request while the first is still pending should not fire another LLM call.
    coordinator.refillInBackground('continue prompt')
    expect(prerenderTurns).toHaveBeenCalledTimes(1)

    pending.resolve([makeTurn('comedian', 'refilled')])
    await vi.waitFor(() => expect(coordinator.isFilling()).toBe(false))
    expect(coordinator.getQueueDepth()).toBe(1)
  })

  it('discards a refillInBackground batch that resolves after cancel() bumped the generation', async () => {
    const pending = deferred<RawTurn[]>()
    const manager = { prerenderTurns: vi.fn(() => pending.promise) } as unknown as GroupChatManager
    const speechQueue = fakeSpeechQueue()
    const coordinator = new PrerenderCoordinator(manager, fakeAudioEngine(), speechQueue)

    coordinator.refillInBackground('continue prompt')
    expect(coordinator.isFilling()).toBe(true)

    coordinator.cancel('scene stopped mid-refill')

    pending.resolve([makeTurn('comedian', 'stale refill')])
    await vi.waitFor(() => expect(coordinator.isFilling()).toBe(false))

    expect(coordinator.getQueueDepth()).toBe(0)
  })

  it('a cancelled refill landing late (worker-late chunks) neither enqueues nor lets a duplicate batch start', async () => {
    const stale = deferred<RawTurn[]>()
    const fresh = deferred<RawTurn[]>()
    const prerenderTurns = vi
      .fn()
      .mockImplementationOnce(() => stale.promise)
      .mockImplementationOnce(() => fresh.promise)
      .mockImplementation(async () => [makeTurn('scientist', 'duplicate batch')])
    const manager = { prerenderTurns } as unknown as GroupChatManager
    const coordinator = new PrerenderCoordinator(manager, fakeAudioEngine(), fakeSpeechQueue())

    coordinator.refillInBackground('continue prompt')
    coordinator.beginScene() // cancel + un-cancel: old batch is still generating in the worker
    coordinator.refillInBackground('continue prompt')
    expect(prerenderTurns).toHaveBeenCalledTimes(2)

    // The cancelled batch's LLM call finally lands while the new refill is still in flight.
    stale.resolve([makeTurn('comedian', 'stale')])
    await new Promise((r) => setTimeout(r, 0))

    // The new generation's refill is still in flight — no third, duplicate LLM batch may start.
    coordinator.refillInBackground('continue prompt')
    expect(prerenderTurns).toHaveBeenCalledTimes(2)

    fresh.resolve([makeTurn('philosopher', 'fresh')])
    await vi.waitFor(() => expect(coordinator.isFilling()).toBe(false))
    expect(coordinator.getQueueDepth()).toBe(1)
    expect(coordinator.takeTurn()?.response).toBe('fresh')
  })
})

describe('PrerenderCoordinator — party-mode invalidation (#307)', () => {
  it('invalidate drops queued turns but, unlike cancel, later refills still run', async () => {
    const prerenderTurns = vi.fn(async () => [makeTurn('comedian', 'a'), makeTurn('philosopher', 'b')])
    const manager = { prerenderTurns } as unknown as GroupChatManager
    const speechQueue = fakeSpeechQueue()
    const coordinator = new PrerenderCoordinator(manager, fakeAudioEngine(), speechQueue)

    await coordinator.fillInitial('seed')
    expect(coordinator.getQueueDepth()).toBeGreaterThan(0)

    coordinator.invalidate('audience vote')
    expect(coordinator.getQueueDepth()).toBe(0)
    expect(coordinator.takeTurn()).toBeNull()
    expect(speechQueue.clearPrerendered).toHaveBeenCalled()

    coordinator.refillInBackground('continue')
    await vi.waitFor(() => expect(coordinator.getQueueDepth()).toBeGreaterThan(0))
  })

  it('invalidateAndDrain aborts the running batch, interrupts the engine and waits for it to stop', async () => {
    const pending = deferred<RawTurn[]>()
    let seenSignal: AbortSignal | undefined
    const prerenderTurns = vi.fn((_p: string, _n: number, opts: { signal?: AbortSignal }) => {
      seenSignal = opts.signal
      return pending.promise
    })
    const interrupt = vi.fn(async () => { pending.resolve([makeTurn('comedian', 'partial')]) })
    const manager = { prerenderTurns, interrupt } as unknown as GroupChatManager
    const coordinator = new PrerenderCoordinator(manager, fakeAudioEngine(), fakeSpeechQueue())

    coordinator.refillInBackground('continue')
    expect(coordinator.hasBatchInFlight()).toBe(true)

    const drained = await coordinator.invalidateAndDrain('human turn', 1000)
    expect(drained).toBe(true)
    expect(seenSignal?.aborted).toBe(true)
    expect(interrupt).toHaveBeenCalledTimes(1)
    expect(coordinator.hasBatchInFlight()).toBe(false)
    // The stale batch landed after the epoch bump: nothing from it may be played.
    await new Promise((r) => setTimeout(r, 0))
    expect(coordinator.getQueueDepth()).toBe(0)
  })

  it('no new refill starts beside a stale batch that is still generating after invalidate', async () => {
    const stale = deferred<RawTurn[]>()
    const prerenderTurns = vi
      .fn()
      .mockImplementationOnce(() => stale.promise)
      .mockImplementation(async () => [makeTurn('scientist', 'fresh')])
    const manager = { prerenderTurns } as unknown as GroupChatManager
    const coordinator = new PrerenderCoordinator(manager, fakeAudioEngine(), fakeSpeechQueue())

    coordinator.refillInBackground('continue')
    coordinator.invalidate('audience vote')
    coordinator.refillInBackground('continue')
    expect(prerenderTurns).toHaveBeenCalledTimes(1)

    stale.resolve([makeTurn('comedian', 'stale')])
    await vi.waitFor(() => expect(coordinator.hasBatchInFlight()).toBe(false))
    await new Promise((r) => setTimeout(r, 0))
    coordinator.refillInBackground('continue')
    expect(prerenderTurns).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(coordinator.getQueueDepth()).toBe(1))
    expect(coordinator.takeTurn()?.response).toBe('fresh')
  })

  it('drain times out (false) when a batch will not stop', async () => {
    const never = new Promise<RawTurn[]>(() => {})
    const manager = { prerenderTurns: vi.fn(() => never) } as unknown as GroupChatManager
    const coordinator = new PrerenderCoordinator(manager, fakeAudioEngine(), fakeSpeechQueue())
    coordinator.refillInBackground('continue')
    await expect(coordinator.invalidateAndDrain('vote', 10)).resolves.toBe(false)
  })
})
