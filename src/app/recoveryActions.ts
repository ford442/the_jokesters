/** One successful recovery owns the panel; failed work unlocks its actions for another try. */
export function createRecoveryActionGate(
  onBusy: (busy: boolean) => void,
  onError: (error: unknown) => void,
): (action: () => void | Promise<void>) => Promise<void> {
  let busy = false
  return async (action) => {
    if (busy) return
    busy = true
    onBusy(true)
    try {
      await action()
    } catch (error) {
      busy = false
      onBusy(false)
      onError(error)
    }
  }
}

export function graphicsRecoveryMessage(error: unknown): { title: string; suggestion: string } | null {
  const text = error instanceof Error ? error.message : String(error)
  if (!/webgl|error creating.*context/i.test(text)) return null
  return {
    title: '3D Graphics Unavailable',
    suggestion: 'WebGL 2 could not start. Enable browser hardware acceleration, close other GPU-heavy tabs, then reload. Switching the language model to CPU does not restore 3D graphics.',
  }
}

export function storageRecoveryMessage(error: unknown): {
  title: string
  suggestion: string
  actions: readonly ErrorPanelAction[]
} | null {
  const name = typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : ''
  const message = typeof error === 'object' && error !== null && 'message' in error
    ? String(error.message)
    : String(error)
  if (!/QuotaExceededError/i.test(name) &&
      !/QuotaExceededError|quota.{0,30}exceed|exceed.{0,30}quota|(?:browser\s+)?storage\s+(?:is\s+)?full|disk\s+(?:is\s+)?full/i.test(message)) return null
  return {
    title: 'Browser storage is full',
    suggestion: 'Clear model cache to free browser storage, then Retry, or choose a smaller model. You can also free site storage in browser settings. Cleared model weights must be downloaded again.',
    actions: ['retry', 'clear_cache', 'try_smaller'],
  }
}

/** Unlike a retry action, a scene may start again once its previous task has unwound. */
export function createExclusiveSceneTask(onPending: (pending: boolean) => void): (task: () => Promise<void>) => Promise<void> {
  let pending = false
  return async (task) => {
    if (pending) return
    pending = true
    onPending(true)
    try {
      await task()
    } finally {
      pending = false
      onPending(false)
    }
  }
}
import type { ErrorPanelAction } from './errorPanelActions'
