import type { Scope } from '../utils/lifecycle'
import type { StageRecoveryState } from '../visuals/stageRecovery'

interface RunRecoveryOptions {
  isReady: () => boolean
  stopPlayback: () => void
  setInputsEnabled: (enabled: boolean) => void
}

/** Recovery notices do not replace the progress/status nodes used by model loading. */
export function wireRunRecovery(scope: Scope, options: RunRecoveryOptions): {
  onStageStateChange: (state: StageRecoveryState) => void
  canInteract: () => boolean
} {
  let graphicsLost = false
  const banner = document.createElement('div')
  banner.id = 'run-recovery-notice'
  banner.setAttribute('role', 'status')
  banner.hidden = true
  banner.style.cssText = 'position:fixed;top:8px;left:5%;right:5%;z-index:10000;padding:12px;background:#30251a;color:#fff;border:1px solid #e6c15a;border-radius:6px;'
  const message = document.createElement('span')
  const reload = document.createElement('button')
  reload.type = 'button'
  reload.textContent = 'Reload page'
  reload.style.marginLeft = '12px'
  const dismiss = document.createElement('button')
  dismiss.type = 'button'
  dismiss.textContent = 'Dismiss'
  dismiss.style.marginLeft = '8px'
  banner.append(message, reload, dismiss)
  document.getElementById('app')?.appendChild(banner)
  scope.add(() => banner.remove())
  scope.listen(reload, 'click', () => {
    reload.disabled = true
    window.location.reload()
  })
  scope.listen(dismiss, 'click', () => { banner.hidden = true })

  const show = (text: string, blocking = false) => {
    if (scope.disposed) return
    message.textContent = text
    dismiss.hidden = blocking
    banner.hidden = false
  }
  const canInteract = () => !graphicsLost && !document.hidden
  const updateInputs = () => {
    const chat = document.getElementById('chat-container')
    if (chat) chat.inert = !canInteract()
    options.setInputsEnabled(options.isReady() && canInteract())
  }
  const visibilityChanged = () => {
    if (document.hidden) {
      if (options.isReady()) options.stopPlayback()
      updateInputs()
      if (graphicsLost) showLost()
      else show(options.isReady()
        ? 'Show stopped while this tab was hidden. Return to the tab, then press Start or send a new message when ready.'
        : 'Tab hidden — stage rendering paused. Model downloads may be throttled; keep this tab open to finish loading.')
    } else {
      updateInputs()
      if (graphicsLost) showLost()
      else if (options.isReady()) show('Tab visible again. Press Start or send a new message when ready; the stopped show will not restart automatically.')
      else banner.hidden = true
    }
  }
  const showLost = () => show(
    '3D graphics context lost — playback stopped. Wait for the browser to restore graphics, or reload the page. Close other GPU-heavy tabs if this repeats.',
    true,
  )

  scope.listen(document, 'visibilitychange', visibilityChanged)
  scope.listen(window, 'offline', () => {
    if (graphicsLost) showLost()
    else show('Connection lost — downloads or cloud sync may be interrupted. Reconnect and wait for retries; if loading stays stuck, reload the page. Completed cached model files are kept.')
  })
  scope.listen(window, 'online', () => {
    if (!graphicsLost) show('Connection restored. Downloads may retry automatically; if loading stays stuck, reload the page.')
  })
  if (document.hidden) visibilityChanged()

  return {
    canInteract,
    onStageStateChange(state) {
      const wasLost = graphicsLost
      graphicsLost = state === 'context-lost'
      if (graphicsLost) {
        if (options.isReady()) options.stopPlayback()
        updateInputs()
        showLost()
      } else if (wasLost) {
        updateInputs()
        show('3D graphics restored. Press Start or send a new message when ready; the stopped show will not restart automatically.')
      }
    },
  }
}
