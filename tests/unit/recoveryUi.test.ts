import { afterEach, describe, expect, it, vi } from 'vitest'
import { Scope } from '../../src/utils/lifecycle'
import { wireRunRecovery } from '../../src/app/runRecovery'
import { showStartupError } from '../../src/app/startupError'

class Element extends EventTarget {
  id = ''
  hidden = false
  inert = false
  disabled = false
  textContent = ''
  type = ''
  style: Record<string, string> = {}
  children: Element[] = []
  parent: Element | null = null
  attributes = new Map<string, string>()
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  append(...children: Element[]) {
    for (const child of children) { child.parent = this; this.children.push(child) }
  }
  appendChild(child: Element) { this.append(child) }
  prepend(child: Element) { child.parent = this; this.children.unshift(child) }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this) }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')) }
}

function setup(ready = true, hidden = false) {
  const app = new Element()
  app.id = 'app'
  const chat = new Element()
  chat.id = 'chat-container'
  app.append(chat)
  const find = (el: Element, id: string): Element | null => el.id === id ? el :
    el.children.map((child) => find(child, id)).find((child) => child !== null) ?? null
  const page = Object.assign(new EventTarget(), {
    hidden,
    body: app,
    createElement: () => new Element(),
    getElementById: (id: string) => find(app, id),
  })
  const reload = vi.fn()
  const win = Object.assign(new EventTarget(), { location: { reload } })
  vi.stubGlobal('document', page)
  vi.stubGlobal('window', win)
  const scope = new Scope()
  const stopPlayback = vi.fn()
  const setInputsEnabled = vi.fn()
  const recovery = wireRunRecovery(scope, { isReady: () => ready, stopPlayback, setInputsEnabled })
  const banner = page.getElementById('run-recovery-notice')!
  const text = () => banner.children[0].textContent
  return { page, win, scope, recovery, app, chat, banner, text, stopPlayback, setInputsEnabled, reload }
}

afterEach(() => vi.unstubAllGlobals())

describe('run recovery UI', () => {
  it('stops a hidden show and never automatically restarts it on return', () => {
    const { page, chat, recovery, text, stopPlayback, setInputsEnabled } = setup()
    page.hidden = true
    page.dispatchEvent(new Event('visibilitychange'))
    expect(stopPlayback).toHaveBeenCalledOnce()
    expect(recovery.canInteract()).toBe(false)
    expect(chat.inert).toBe(true)
    expect(setInputsEnabled).toHaveBeenLastCalledWith(false)
    page.hidden = false
    page.dispatchEvent(new Event('visibilitychange'))
    expect(stopPlayback).toHaveBeenCalledOnce()
    expect(chat.inert).toBe(false)
    expect(text()).toContain('will not restart automatically')
  })

  it('does not interrupt startup downloads just because the tab is hidden', () => {
    const { page, stopPlayback, text, setInputsEnabled } = setup(false, true)
    expect(stopPlayback).not.toHaveBeenCalled()
    expect(text()).toContain('downloads may be throttled')
    page.hidden = false
    page.dispatchEvent(new Event('visibilitychange'))
    expect(setInputsEnabled).toHaveBeenLastCalledWith(false)
  })

  it('keeps graphics loss blocking across offline/visible transitions until restored', () => {
    const { recovery, win, page, text, banner, chat, stopPlayback, setInputsEnabled } = setup()
    recovery.onStageStateChange('context-lost')
    expect(stopPlayback).toHaveBeenCalledOnce()
    expect(text()).toContain('context lost')
    expect(banner.children[2].hidden).toBe(true)
    win.dispatchEvent(new Event('offline'))
    page.dispatchEvent(new Event('visibilitychange'))
    expect(text()).toContain('context lost')
    expect(chat.inert).toBe(true)
    expect(setInputsEnabled).toHaveBeenLastCalledWith(false)
    recovery.onStageStateChange('ready')
    expect(chat.inert).toBe(false)
    expect(text()).toContain('graphics restored')
    expect(setInputsEnabled).toHaveBeenLastCalledWith(true)
  })

  it('does not enable the show when a lost context restores in a hidden tab', () => {
    const { recovery, page, setInputsEnabled, chat } = setup()
    recovery.onStageStateChange('context-lost')
    page.hidden = true
    recovery.onStageStateChange('hidden')
    expect(chat.inert).toBe(true)
    expect(setInputsEnabled).toHaveBeenLastCalledWith(false)
  })

  it('offers reload for interrupted downloads without clearing model caches', () => {
    const { win, text, banner, reload } = setup(false)
    win.dispatchEvent(new Event('offline'))
    expect(text()).toContain('Completed cached model files are kept')
    banner.children[1].click()
    banner.children[1].click()
    expect(reload).toHaveBeenCalledOnce()
  })

  it('removes its banner and listeners when a failed run is disposed', async () => {
    const { scope, page, win, banner, stopPlayback } = setup()
    await scope.dispose()
    page.hidden = true
    page.dispatchEvent(new Event('visibilitychange'))
    win.dispatchEvent(new Event('offline'))
    expect(stopPlayback).not.toHaveBeenCalled()
    expect(page.getElementById(banner.id)).toBeNull()
  })
})

describe('startup failure UI', () => {
  it('offers readable WebGL recovery and an actionable reload before bootstrap loads', () => {
    const { app, scope, reload } = setup(false)
    showStartupError(new Error('WebGL 2 is not supported'), scope)
    const panel = app.children[0]
    expect(panel.attributes.get('role')).toBe('alert')
    expect(panel.children[1].textContent).toContain('hardware acceleration')
    panel.children[2].click()
    panel.children[2].click()
    expect(reload).toHaveBeenCalledOnce()
  })
})
