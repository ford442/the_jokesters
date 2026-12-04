/** Validate actual Apache/CDN responses, not Vite preview (which ignores .htaccess). */
export function resolveSmokeFlows(url, explicitFlows) {
  return explicitFlows ?? `launch,script,presets,error${url ? ',headers' : ''}`
}

export function cacheHeaderProblems(headers, immutable) {
  const problems = []
  const cache = headers.get('cache-control') ?? ''
  if (immutable) {
    if (!/\bimmutable\b/i.test(cache) || !/\bmax-age=[1-9]\d*/i.test(cache)) {
      problems.push(`hashed asset must be immutable with a positive max-age: ${cache}`)
    }
  } else if (/\bimmutable\b/i.test(cache) || !/(?:\bno-cache\b|\bmax-age=0\b)/i.test(cache)) {
    problems.push(`mutable resource must revalidate and not be immutable: ${cache}`)
  }
  for (const [name, expected] of [
    ['cross-origin-opener-policy', 'same-origin'],
    ['cross-origin-embedder-policy', 'credentialless'],
  ]) {
    if (headers.get(name) !== expected) problems.push(`${name} must appear once as ${expected}: ${headers.get(name)}`)
  }
  return problems
}

export async function checkDeploymentHeaders(base) {
  const problems = []
  const checks = []
  const response = await fetch(base, { cache: 'no-store' })
  if (!response.ok) throw new Error(`HTML HTTP ${response.status}`)
  const html = await response.text()
  const hashed = [...html.matchAll(/(?:src|href)=["']([^"']*\/?assets\/[^"']+-[A-Za-z0-9_-]{8}\.(?:js|css))["']/g)]
    .map((match) => match[1])
  if (!hashed.length) problems.push('no Vite hashed JS/CSS found in deployed HTML')
  const urls = [
    ['', false], ['index.html', false], ['service-worker.js', false],
    ['manifest.webmanifest', false], ['version.json', false],
    ['assets/ort/ort-wasm-simd-threaded.jsep.wasm', false],
    ['assets/ort/ort-wasm-simd-threaded.jsep.mjs', false],
    ...hashed.map((url) => [url, true]),
  ]
  for (const [relative, immutable] of urls) {
    const url = new URL(relative, base).href
    const result = await fetch(url, { method: 'HEAD', cache: 'no-store' })
    checks.push({ url, status: result.status, cacheControl: result.headers.get('cache-control') })
    if (!result.ok) problems.push(`${url}: HTTP ${result.status}`)
    for (const problem of cacheHeaderProblems(result.headers, immutable)) problems.push(`${url}: ${problem}`)
  }
  return { problems, checks }
}
