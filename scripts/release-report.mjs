#!/usr/bin/env node
/**
 * "State of the App" markdown from smoke results (#452).
 *
 *   npm run release:report -- [--report smoke-report/report.json] [--release "2/5"] [--out state-of-the-app.md]
 *
 * Fills the Live-app and per-flow sections from report.json; build/test rows and the
 * verdict are left for the release owner when they are not in the report.
 */
import fs from 'node:fs'

const argv = process.argv.slice(2)
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt }
const reportPath = opt('report', 'smoke-report/report.json')
const release = opt('release', '?/5')
const outPath = opt('out', '')
const r = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
const flows = Object.values(r.flows)

const problems = flows.flatMap((f) => f.problems.map((p) => ({ flow: f.name, p })))
const consoleErrs = problems.filter((x) => x.p.startsWith('console:'))
const exceptions = problems.filter((x) => x.p.startsWith('exception:'))
const requests = problems.filter((x) => x.p.startsWith('request:'))
const coi = problems.some((x) => x.p.startsWith('crossOriginIsolated')) ? 'false' : (r.flows.launch ? 'true' : 'not checked')
const list = (xs) => (xs.length ? `${xs.length}: ${xs.map((x) => `\`${x.flow}\` ${x.p.replace(/\|/g, '\\|').slice(0, 160)}`).join('<br>')}` : '0')

const md = `## State of the App: Release ${release}
**Date:** ${r.finishedAt ?? r.startedAt}            **Verdict:** ${r.ok ? 'Smoke passed; release evidence requires owner review (not a release approval)' : 'NO-GO (smoke failed)'}
**Deployed URL:** ${r.url}
**Commit SHA (full):** ${r.versionSha ?? 'unknown'}            **Live version.json matches:** ${problems.some((x) => x.p.includes('version.json')) ? 'no' : 'confirm against exact build commit'}
**Browser, OS, GPU:** record the browser version, OS, CPU, GPU and RAM used for this run; do not infer hardware from this report generator

### Build and tests
| Step | Result |
|---|---|
| npm ci | |
| verify:wllama | |
| typecheck | |
| lint:ci | |
| registry:check | |
| test:coverage:ci (passed/total, line %) | |
| build (warnings) | |
| budget:check (initial / largest / total JS / dist) | |
| CI runs for this SHA (links) | |

### Live app
| Check | Result |
|---|---|
| Console errors (count and text) | ${list(consoleErrs)} |
| Uncaught exceptions | ${list(exceptions)} |
| Failed or >= 400 requests | ${list(requests)} |
| crossOriginIsolated | ${coi} |
| Core flows exercised | ${flows.map((f) => `${f.name} ${f.ok ? '✅' : '❌'}`).join(', ')} |

### Smoke results per flow
${flows.map((f) => `- **${f.name}** — ${f.ok ? 'PASS' : 'FAIL'} (${(f.durationMs / 1000).toFixed(1)} s)` +
  f.notes.map((n) => `\n  - ${n}`).join('') +
  f.problems.map((p) => `\n  - ✗ ${p.slice(0, 300)}`).join('') +
  f.allowed.map((a) => `\n  - ~ allowlisted ${a.kind}: ${a.text.slice(0, 120)} (${a.reason})`).join('')).join('\n')}

### Screenshots of the deployed app
${flows.flatMap((f) => f.screenshots).map((s) => `- ${s}`).join('\n') || '_none_'}

### Release 4/5 performance and edge-case evidence
| Measurement / artifact | Result |
|---|---|
| Cold startup transfer (through usable launch, includes dynamic imports) | ${r.startupTransfer ? `${r.startupTransfer.bytes} bytes / ${r.startupTransfer.maxBytes} byte budget — ${r.startupTransfer.passed ? 'PASS' : 'FAIL'}; request detail in smoke JSON` : 'NOT MEASURED — run launch smoke'} |
| Bundle total gzip / startup transfer before → after | NOT VERIFIED — attach budget output for both commits |
| Injected benchmark failure CI run | NOT VERIFIED — attach failing run link |
| FPS p95 / 5-minute heap growth / TTS latency / tokens per second | NOT VERIFIED — attach production-browser performance JSON and hardware details |
| CPU generation long-task trace (maximum 200 ms) | NOT VERIFIED — attach trace |
| CPU preset peak process memory (LLM + voice) | NOT VERIFIED — JS heap alone excludes WASM, workers and GPU memory |
| 30-minute soak with mode switches, worker count and uncaught errors | NOT VERIFIED — attach soak trace |
| Second-visit model and voice network log (zero weight downloads) | NOT VERIFIED — attach cold/warm profile network logs |
| Live staging cache headers / offline behavior / recovery checks | Confirm smoke notes below and attach missing manual checks |

Do not close Refs #454 until the clean exact-commit build, staging deployment, matching live SHA,
post-deploy smoke, live screenshots and all required hardware evidence have been reviewed.

### Known issues and waivers (with links)
### Not verified (and why)
`
if (outPath) fs.writeFileSync(outPath, md)
else process.stdout.write(md)
