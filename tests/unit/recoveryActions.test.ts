import { describe, expect, it, vi } from 'vitest'
import { createExclusiveSceneTask, createRecoveryActionGate, graphicsRecoveryMessage, storageRecoveryMessage } from '../../src/app/recoveryActions'

describe('recovery actions', () => {
  it('claims a recovery synchronously, including clicks on different actions', async () => {
    const busy = vi.fn()
    const failed = vi.fn()
    const retry = vi.fn()
    let finish!: () => void
    const gate = createRecoveryActionGate(busy, failed)
    const clearing = gate(() => new Promise<void>((resolve) => { finish = resolve }))
    await gate(retry)
    expect(retry).not.toHaveBeenCalled()
    finish()
    await clearing
    await gate(retry)
    expect(retry).not.toHaveBeenCalled()
    expect(busy).toHaveBeenCalledExactlyOnceWith(true)
    expect(failed).not.toHaveBeenCalled()
  })

  it('unlocks failed cache operations instead of pretending they succeeded', async () => {
    const busy = vi.fn()
    const failed = vi.fn()
    const error = new Error('Cache unavailable')
    const gate = createRecoveryActionGate(busy, failed)
    await gate(() => { throw error })
    expect(failed).toHaveBeenCalledWith(error)
    expect(busy).toHaveBeenLastCalledWith(false)
    const retry = vi.fn()
    await gate(retry)
    expect(retry).toHaveBeenCalledOnce()
  })

  it('distinguishes graphics availability from LLM/WebGPU availability', () => {
    expect(graphicsRecoveryMessage(new Error('WebGL 2 is not supported'))?.title).toBe('3D Graphics Unavailable')
    expect(graphicsRecoveryMessage(new Error('Error creating WebGL context.'))?.suggestion).toContain('hardware acceleration')
    expect(graphicsRecoveryMessage(new Error('No WebGPU adapter'))).toBeNull()
    expect(graphicsRecoveryMessage(new Error('Failed to fetch'))).toBeNull()
  })

  it('recognizes quota errors by name even when their message is generic', () => {
    const error = new DOMException('The operation failed.', 'QuotaExceededError')
    const recovery = storageRecoveryMessage(error)
    expect(recovery?.title).toBe('Browser storage is full')
    expect(recovery?.actions).toEqual(['retry', 'clear_cache', 'try_smaller'])
    expect(recovery?.suggestion).toContain('downloaded again')
    expect(error.message).toBe('The operation failed.')
    expect(storageRecoveryMessage({ name: 'QuotaExceededError', message: 'write failed' })?.title).toBe(recovery?.title)
  })

  it.each([
    'Failed to execute put: quota exceeded.',
    'The requested storage quota was exceeded.',
    'QuotaExceededError: Cache write failed.',
    'Browser storage is full',
    'Storage full',
    'Disk is full',
  ])('recognizes storage exhaustion in a message: %s', (message) => {
    expect(storageRecoveryMessage(new Error(message))?.actions).toContain('clear_cache')
    expect(storageRecoveryMessage(message)?.title).toBe('Browser storage is full')
  })

  it('does not reclassify network, GPU memory, or generic storage failures as quota', () => {
    expect(storageRecoveryMessage(new Error('GPU out of memory'))).toBeNull()
    expect(storageRecoveryMessage(new Error('Failed to fetch'))).toBeNull()
    expect(storageRecoveryMessage(new Error('Storage access denied'))).toBeNull()
  })

  it('blocks double Start and rapid restart until the old scene task unwinds', async () => {
    const pending = vi.fn()
    const run = createExclusiveSceneTask(pending)
    let finish!: () => void
    const oldScene = run(() => new Promise<void>((resolve) => { finish = resolve }))
    const nextScene = vi.fn(async () => {})
    await run(nextScene)
    expect(nextScene).not.toHaveBeenCalled()
    finish()
    await oldScene
    expect(pending).toHaveBeenLastCalledWith(false)
    await run(nextScene)
    expect(nextScene).toHaveBeenCalledOnce()
  })

  it('unlocks scene Start even if an old task fails during cancellation', async () => {
    const pending = vi.fn()
    const run = createExclusiveSceneTask(pending)
    await expect(run(async () => { throw new Error('interrupted') })).rejects.toThrow('interrupted')
    const nextScene = vi.fn(async () => {})
    await run(nextScene)
    expect(nextScene).toHaveBeenCalledOnce()
    expect(pending).toHaveBeenLastCalledWith(false)
  })
})
