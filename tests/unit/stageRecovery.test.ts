import { describe, expect, it, vi } from 'vitest'
import { Scope } from '../../src/utils/lifecycle'
import { StageRecovery } from '../../src/visuals/stageRecovery'

function setup(hidden = false) {
  const scope = new Scope()
  const canvas = new EventTarget()
  const page = Object.assign(new EventTarget(), { hidden })
  const changed = vi.fn()
  const recovery = new StageRecovery(scope, canvas, page, changed)
  return { scope, canvas, page, changed, recovery }
}

describe('stage recovery', () => {
  it('prevents default loss handling, pauses, and resumes only after restoration', () => {
    const { canvas, recovery, changed } = setup()
    const lost = new Event('webglcontextlost', { cancelable: true })
    canvas.dispatchEvent(lost)
    canvas.dispatchEvent(new Event('webglcontextlost'))
    expect(lost.defaultPrevented).toBe(true)
    expect(recovery.paused).toBe(true)
    expect(changed).toHaveBeenCalledExactlyOnceWith('context-lost')
    canvas.dispatchEvent(new Event('webglcontextrestored'))
    expect(recovery.paused).toBe(false)
    expect(changed).toHaveBeenLastCalledWith('ready')
  })

  it('never resumes a hidden tab on context restoration', () => {
    const { canvas, page, recovery, changed } = setup(true)
    expect(recovery.paused).toBe(true)
    canvas.dispatchEvent(new Event('webglcontextlost'))
    canvas.dispatchEvent(new Event('webglcontextrestored'))
    expect(recovery.paused).toBe(true)
    expect(changed).toHaveBeenLastCalledWith('hidden')
    page.hidden = false
    page.dispatchEvent(new Event('visibilitychange'))
    expect(recovery.paused).toBe(false)
  })

  it('does not resume a lost context just because the tab becomes visible', () => {
    const { canvas, page, recovery } = setup(true)
    canvas.dispatchEvent(new Event('webglcontextlost'))
    page.hidden = false
    page.dispatchEvent(new Event('visibilitychange'))
    expect(recovery.paused).toBe(true)
  })

  it('removes all recovery listeners on disposal', async () => {
    const { canvas, page, scope, changed } = setup()
    await scope.dispose()
    canvas.dispatchEvent(new Event('webglcontextlost'))
    page.hidden = true
    page.dispatchEvent(new Event('visibilitychange'))
    expect(changed).not.toHaveBeenCalled()
  })

  it('discards pending playback across hide/restore and explicit stop/restart', () => {
    const { page, recovery } = setup()
    const oldPlayback = recovery.capturePlaybackGuard()
    expect(oldPlayback()).toBe(true)
    page.hidden = true
    page.dispatchEvent(new Event('visibilitychange'))
    page.hidden = false
    page.dispatchEvent(new Event('visibilitychange'))
    expect(oldPlayback()).toBe(false)
    const nextPlayback = recovery.capturePlaybackGuard()
    expect(nextPlayback()).toBe(true)
    recovery.invalidatePlayback()
    expect(nextPlayback()).toBe(false)
    expect(recovery.capturePlaybackGuard()()).toBe(true)
  })
})
