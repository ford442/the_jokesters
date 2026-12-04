import { describe, expect, it, vi } from 'vitest'
import type { Page } from 'playwright'
import { startStartupTransfer } from '../../scripts/startup-transfer.mjs'

function harness() {
  const handlers = new Map<string, (event: Record<string, unknown>) => void>()
  const session = {
    on: (name: string, handler: (event: Record<string, unknown>) => void) => handlers.set(name, handler),
    send: vi.fn().mockResolvedValue(undefined),
    detach: vi.fn().mockResolvedValue(undefined),
  }
  const page = { context: () => ({ newCDPSession: async () => session }) } as unknown as Page
  const emit = (event: string, data: Record<string, unknown>) => handlers.get(event)?.(data)
  return { page, session, emit }
}

describe('startup-transfer wire budget', () => {
  it('counts dynamic imports, cross-origin and partially received requests without double-counting', async () => {
    const { page, session, emit } = harness()
    const finish = await startStartupTransfer(page, 1000)
    emit('Network.requestWillBeSent', { requestId: 'entry', request: { url: 'https://app.test/assets/index.js' } })
    emit('Network.dataReceived', { requestId: 'entry', encodedDataLength: 100 })
    emit('Network.loadingFinished', { requestId: 'entry', encodedDataLength: 120 })
    emit('Network.requestWillBeSent', { requestId: 'dynamic', request: { url: 'https://app.test/assets/bootstrap.js' } })
    emit('Network.loadingFinished', { requestId: 'dynamic', encodedDataLength: 500 })
    emit('Network.requestWillBeSent', { requestId: 'remote', request: { url: 'https://cdn.test/config.json' } })
    emit('Network.dataReceived', { requestId: 'remote', encodedDataLength: 200 })
    expect(await finish()).toMatchObject({ bytes: 820, passed: true })
    expect(session.send).toHaveBeenCalledWith('Network.setCacheDisabled', { cacheDisabled: true })
    expect(session.detach).toHaveBeenCalledOnce()
  })

  it('fails over budget, missing measurements and failed requests', async () => {
    const { page, emit } = harness()
    const finish = await startStartupTransfer(page, 100)
    emit('Network.requestWillBeSent', { requestId: '1', request: { url: 'https://app.test/' } })
    emit('Network.loadingFinished', { requestId: '1', encodedDataLength: 101 })
    expect(await finish()).toMatchObject({ passed: false })

    const empty = harness()
    expect(await (await startStartupTransfer(empty.page, 100))()).toMatchObject({ passed: false })
    const failed = harness()
    const failedFinish = await startStartupTransfer(failed.page, 100)
    failed.emit('Network.requestWillBeSent', { requestId: '1', request: { url: 'https://app.test/' } })
    failed.emit('Network.dataReceived', { requestId: '1', encodedDataLength: 10 })
    failed.emit('Network.loadingFailed', { requestId: '1', errorText: 'net::ERR_CONNECTION_RESET' })
    expect(await failedFinish()).toMatchObject({ bytes: 10, passed: false })
  })

  it('removes URL credentials and signed query parameters from publishable evidence', async () => {
    const { page, emit } = harness()
    const finish = await startStartupTransfer(page, 1000)
    const resourceUrl = new URL('https://cdn.test/assets/index.js?signature=placeholder#fragment')
    resourceUrl.username = 'example'
    resourceUrl.password = 'placeholder'
    emit('Network.requestWillBeSent', {
      requestId: 'private',
      request: { url: resourceUrl.href },
    })
    emit('Network.loadingFinished', { requestId: 'private', encodedDataLength: 100 })
    const result = await finish()
    expect(result.requests).toEqual([{ url: 'https://cdn.test/assets/index.js', bytes: 100, complete: true }])
    expect(result.passed).toBe(true)
  })
})
