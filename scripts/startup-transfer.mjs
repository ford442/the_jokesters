/**
 * Cold-navigation wire bytes through the first usable launch screen, including dynamic
 * imports. CDP counts cross-origin responses too, unlike Resource Timing without TAO.
 */
export async function startStartupTransfer(page, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new Error('Invalid startup-transfer budget')
  const session = await page.context().newCDPSession(page)
  const requests = new Map()
  session.on('Network.requestWillBeSent', ({ requestId, request, redirectResponse }) => {
    if (redirectResponse) {
      const previous = requests.get(requestId)
      if (previous) requests.set(`${requestId}:redirect:${requests.size}`, {
        ...previous, bytes: redirectResponse.encodedDataLength, complete: true,
      })
    }
    requests.set(requestId, { url: request.url, bytes: 0, complete: false })
  })
  session.on('Network.dataReceived', ({ requestId, encodedDataLength }) => {
    const request = requests.get(requestId)
    if (request) request.bytes += encodedDataLength
  })
  session.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
    const request = requests.get(requestId)
    if (request) Object.assign(request, { bytes: encodedDataLength, complete: true })
  })
  session.on('Network.loadingFailed', ({ requestId, errorText }) => {
    const request = requests.get(requestId)
    if (request) request.error = errorText
  })
  await session.send('Network.enable')
  // A fresh smoke BrowserContext also avoids an existing service worker or model cache.
  await session.send('Network.setCacheDisabled', { cacheDisabled: true })
  return async () => {
    try {
      const entries = [...requests.values()].filter(({ url }) => /^https?:/.test(url)).map(request => {
        const url = new URL(request.url)
        // Evidence can be published; signed queries and URL credentials must not be.
        url.search = ''
        url.hash = ''
        url.username = ''
        url.password = ''
        return { ...request, url: url.href }
      })
      const bytes = entries.reduce((sum, request) => sum + request.bytes, 0)
      return {
        measurement: 'Cold-navigation encoded wire bytes until Load is visible and enabled; includes dynamic imports and partial in-flight transfers',
        bytes,
        maxBytes,
        passed: bytes > 0 && bytes <= maxBytes && !entries.some((request) => request.error),
        requests: entries,
      }
    } finally {
      await session.detach()
    }
  }
}
