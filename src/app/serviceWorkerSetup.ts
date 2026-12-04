import { registerSW } from 'virtual:pwa-register'
import { reloadOnceForIsolation } from './isolationReload'
import type { Scope } from '../utils/lifecycle'
import { parseStripeKillSwitch, consumePreferMirror } from '../utils/dualDomainStripe'

/**
 * App-scoped service-worker registration and dual-domain stripe config.
 * Page-lifetime: call once per page load (from `main.ts`), not per `initApp()`
 * attempt — retries must not register a second `controllerchange` listener.
 */
export function setupServiceWorker(scope: Scope): void {
  if ('serviceWorker' in navigator) {
    try {
      reloadOnceForIsolation({ scope })
      registerSW({
        onNeedRefresh() {
          console.log('[ServiceWorker] New content available, please refresh.')
        },
      })
      console.log('[ServiceWorker] Registered via virtual:pwa-register')

      const invertOrigins = consumePreferMirror()
      const stripeConfig = {
        ...parseStripeKillSwitch({
          search: window.location.search,
          storageGet: (key) => {
            try {
              return localStorage.getItem(key)
            } catch {
              return null
            }
          },
        }),
        invertOrigins,
      }
      const stripeMessage = {
        type: 'SET_STRIPE_CONFIG',
        enabled: stripeConfig.enabled,
        raceFirstByte: stripeConfig.raceFirstByte,
        invertOrigins: stripeConfig.invertOrigins,
      }
      navigator.serviceWorker.controller?.postMessage(stripeMessage)
      void navigator.serviceWorker.ready
        .then((reg) => {
          reg.active?.postMessage(stripeMessage)
        })
        .catch(() => {
          /* registration still in flight */
        })
      scope.listen(navigator.serviceWorker, 'controllerchange', () => {
        navigator.serviceWorker.controller?.postMessage(stripeMessage)
      })
      console.log('[ServiceWorker] Dual-domain stripe', stripeConfig)
    } catch (error) {
      console.warn('[ServiceWorker] Registration failed (non-critical):', error)
    }
  }
}
