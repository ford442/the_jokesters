import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { cacheHeaderProblems, resolveSmokeFlows } from '../../scripts/smoke-headers.mjs'

function headers(cacheControl) {
  return new Headers({
    'cache-control': cacheControl,
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-embedder-policy': 'credentialless',
  })
}

describe('deployment header policy', () => {
  it('checks headers by default for deployed URLs, but not Vite preview or explicit focused flows', () => {
    expect(resolveSmokeFlows('https://staging.test/the-jokesters/', undefined).split(',')).toContain('headers')
    expect(resolveSmokeFlows('', undefined).split(',')).not.toContain('headers')
    expect(resolveSmokeFlows('https://staging.test/', 'launch')).toBe('launch')
    expect(resolveSmokeFlows('', 'headers')).toBe('headers')
  })

  it('requires mutable HTML, SW, manifest, version and WASM to revalidate', () => {
    expect(cacheHeaderProblems(headers('no-cache, must-revalidate'), false)).toEqual([])
    expect(cacheHeaderProblems(headers('public, max-age=31536000, immutable'), false)).not.toEqual([])
    expect(cacheHeaderProblems(headers('public, max-age=3600'), false)).not.toEqual([])
    expect(cacheHeaderProblems(headers(''), false)).not.toEqual([])
  })

  it('requires hashed assets to have immutable positive max-age', () => {
    expect(cacheHeaderProblems(headers('public, max-age=31536000, immutable'), true)).toEqual([])
    expect(cacheHeaderProblems(headers('no-cache'), true)).not.toEqual([])
  })

  it('rejects duplicate isolation policies', () => {
    const responseHeaders = headers('no-cache')
    responseHeaders.append('cross-origin-opener-policy', 'same-origin')
    expect(cacheHeaderProblems(responseHeaders, false)).not.toEqual([])
  })

  it('only grants immutable to Vite-hashed assets, never unhashed release files', () => {
    const source = readFileSync(new URL('../../public/.htaccess', import.meta.url), 'utf8')
    const mutable = new RegExp(source.match(/FilesMatch "\(\?i\)(.+?)"/)[1], 'i')
    expect(mutable.test('ort-wasm-simd-threaded.jsep.mjs')).toBe(true)
    const pattern = source.match(/m#(.+?)#/)[1]
    const immutable = new RegExp(pattern)
    for (const url of ['/the-jokesters/assets/index-Ab12_cdE.js', '/staging/assets/style-12345678.css']) {
      expect(immutable.test(url)).toBe(true)
    }
    for (const url of [
      '/the-jokesters/index.html', '/the-jokesters/service-worker.js',
      '/the-jokesters/manifest.webmanifest', '/the-jokesters/version.json',
      '/the-jokesters/assets/ort/ort-wasm-simd-threaded.jsep.wasm',
      '/the-jokesters/assets/ort/ort-wasm-simd-threaded.jsep.mjs',
      '/the-jokesters/assets/audio-processor.js', '/foreign-12345678.js',
    ]) expect(immutable.test(url)).toBe(false)
  })

  it('does not advertise offline cold starts without a shell precache', () => {
    const setup = readFileSync(new URL('../../src/app/serviceWorkerSetup.ts', import.meta.url), 'utf8')
    const worker = readFileSync(new URL('../../src/service-worker.ts', import.meta.url), 'utf8')
    expect(setup).not.toContain('onOfflineReady')
    expect(worker).not.toContain('precacheAndRoute')
    expect(worker).toContain('no offline cold starts')
  })
})
