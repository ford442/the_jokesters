# Production browser performance gate

`npm run perf` typechecks and uses the application's Vite **production build**
with `PERF_BENCHMARK=1` to add a benchmark entry to the actual shared graph.
Artifacts are isolated in `release-evidence/perf-dist/`, never deployable `dist/`.
Playwright Chromium loads only those static production files through Vite **preview**,
with COOP `same-origin` and COEP `credentialless`. No dev server, Node browser
mocks, synthetic token counters, or fake voice timings participate in the gate.
The benchmark entry is separate from the deployed app entry so it can invoke
real rendering/inference without automating onboarding. It is not a full
application end-to-end benchmark.

```sh
npx playwright install chromium
npm run perf:quick       # 30 seconds rendering + inference
npm run perf:ci          # 60 seconds rendering + inference
npm run perf:full        # 5 minutes rendering + inference
```

All four suites are mandatory: FPS, memory, TTS, LLM. Missing APIs, prerequisites,
samples, execution errors, skips, network errors, timeouts, and threshold
violations fail with a nonzero exit. `--skip-*` is rejected. Results always
attempt to write `perf-results.json`, including execution failures. Build errors
also fail the command; a report may be absent when the production build fails.
CI treats an absent or malformed report as failure and never continues past a
failed benchmark as if it passed.

## Real inference prerequisites

Ordinary hosted Linux runners cannot provide hardware performance evidence.
The default workflow **fails explicitly** for missing inference prerequisites.
Provision a trusted self-hosted runner with label `jokesters-perf-gpu`, then use
the workflow's `hardware` dispatch input for a complete hardware run. Do not
enable that runner for arbitrary untrusted pull request code.

```sh
PERF_HARDWARE=1 \
PERF_MODEL_ID=Hermes-3-Llama-3.2-3B-q4f32_1-MLC \
PERF_TTS_MODEL_PATH=https://storage.1ink.us/tts/onnx \
npm run perf:ci
```

Requires a working browser WebGPU adapter, sufficient VRAM, real downloadable
MLC weights/WASM libraries and Supertonic ONNX models/voice styles. The selected
model must match `PERF_ENGINE` (`mlc`, default, or `transformers` forced to CPU/WASM)
and exist in `UNIFIED_MODELS` or `TRANSFORMERS_MODELS`. No API fallback or smaller-model
substitution occurs. TTS uses the application's optimized worker adapter and
validates finite non-silent audio. Each iteration has a unique phrase to avoid
measuring cache hits; one unmeasured warmup precedes inference measurements.
LLM throughput uses engine-reported decode tokens/sec and completion tokens,
not stream-event counts or text-length estimates. Missing engine usage fails.

For CPU runs set `PERF_ENGINE=transformers` and
`PERF_MODEL_ID=Qwen2.5-0.5B-Instruct-ONNX`. The Long Tasks API is required, and
a main-thread task over 200 ms during CPU model init/generation fails.

Thresholds come directly from `perf-budget.json`: fifth-percentile frame rate
at least `fps.min`, JS heap growth at most `memoryLeak.maxHeapGrowthMB`,
95th-percentile real synthesis latency at most `ttsLatency.max`, and mean decode
throughput at least `llmTokensPerSec.min`. No hidden CI tolerances apply.
Memory is measured across the rendering workload, not asserted to prove absence
of whole-application/GPU leaks. Rendering uses the real Three.js `Stage`, with
active actors rotating, but does not pretend the actor activity is LLM output.

Optional environment:
- `PERF_BROWSER_EXECUTABLE`: installed Chromium executable.
- `PERF_SOFTWARE_RENDERING=1`: explicitly use SwiftShader for rendering checks;
  results identify the actual renderer, **not hardware GPU performance**.
- `PERF_TIMEOUT_MS`: overall browser workload deadline (default 20 minutes).
- `PERF_RENDER_DURATION_MS`: explicit rendering/heap workload duration, minimum
  1000 ms. For a 30-minute session use `1800000` and increase `PERF_TIMEOUT_MS`
  accordingly. This does not claim a continuous 30-minute generated conversation.

Reports include long-task entries, exposed browser/device information, renderer
and available WebGPU adapter details, measured rendering heap samples,
inference heap snapshots, CDP page metrics, and encoded network transfer records.
Before printing or saving evidence, URLs have userinfo, query strings and
fragments removed, including URLs embedded in browser/request error messages.
The same browser profile reloads the benchmark entry after measurement for a
warm-shell transfer sample; **that is not a second model/application launch**.
Page/CDP JS heap measurements exclude worker WASM/GPU and total process memory.

`npm run perf -- --duration=quick --inject-failure=fps` (or memory/tts/llm) must
exit nonzero and report the injected failure. Workflow dispatch exposes the same
failure injection. `tests/unit/performanceGate.test.ts` proves that otherwise
passing reports fail for a missing suite, skipped/failed suite, empty or invalid
measurement, threshold violation, execution failure, or non-production context.

The older exported benchmark classes remain available for manual experiments.
They are **not the CI entry point**. `setup-env.ts` is legacy test scaffolding
and is never imported by the production gate.
