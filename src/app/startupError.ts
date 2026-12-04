import type { Scope } from '../utils/lifecycle'
import { graphicsRecoveryMessage } from './recoveryActions'

/** Also works before bootstrap chunks or the model picker have loaded. */
export function showStartupError(error: unknown, scope: Scope): void {
  const host = document.getElementById('app') ?? document.body
  const panel = document.createElement('div')
  panel.setAttribute('role', 'alert')
  panel.style.cssText = 'position:relative;z-index:10001;color:white;background:#7a2525;padding:12px;border-radius:6px;'
  const detail = document.createElement('pre')
  detail.style.whiteSpace = 'pre-wrap'
  detail.textContent = `Startup error: ${error instanceof Error ? error.message : String(error)}`
  const suggestion = document.createElement('p')
  suggestion.textContent = graphicsRecoveryMessage(error)?.suggestion ??
    'Check your connection, then reload the page to retry startup. Completed cached model files are kept.'
  const reload = document.createElement('button')
  reload.type = 'button'
  reload.textContent = 'Reload page'
  scope.listen(reload, 'click', () => {
    reload.disabled = true
    window.location.reload()
  })
  panel.append(detail, suggestion, reload)
  host.prepend(panel)
}
