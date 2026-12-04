# Performance Guardrails

The release performance gate measures **production-built browser code**, not Node
browser mocks. See [the runner guide](../tests/perf/README.md) for prerequisites
and configuration.

| Metric | Threshold | Actual measurement |
|---|---|---|
| FPS | ≥30 | Fifth-percentile FPS during real Three.js Stage rendering |
| JS heap growth | ≤50 MB | Chromium main-page heap growth during rendering |
| TTS latency | ≤50 ms | 95th-percentile real Supertonic worker synthesis |
| LLM throughput | ≥40 tok/sec | Mean engine-reported decode tokens/sec |

Thresholds are loaded from `perf-budget.json`; no CI tolerance is silently
applied. Rendering/heap checks are not claims of complete application, GPU, or
worker/WASM memory coverage. Software renderer results are labelled as such.

## Running the gate

```sh
npx playwright install chromium
npm run perf:quick    # 30-second rendering workload
npm run perf:ci       # 60-second rendering workload
npm run perf:full     # five-minute rendering workload
```

Each command typechecks and builds an additional benchmark entry in the actual
Vite production graph (`PERF_BENCHMARK=1`), with output isolated in
`release-evidence/perf-dist/` so deployable `dist/` is untouched.
Playwright loads those static artifacts through preview, with
COOP/COEP and cross-origin isolation required. The benchmark entry imports the
real application Stage and inference adapters; it does not automate the whole
application UI. `npm run perf:browser` uses the same production gate, not a dev
server measurement.

All four suites are mandatory. Exceptions, skips, zero/invalid samples, missing
results, missing APIs or model assets, browser/network errors, timeouts, and
threshold violations return nonzero. `--skip-*` is rejected. A missing/malformed
report is also a workflow failure. Legacy `runAllBenchmarks` exports are manual
experiments, not release evidence; missing suites no longer count as success.

## Provisioned inference runners

Real inference is opt-in because it downloads substantial models and needs
explicitly provisioned hardware/assets:

```sh
PERF_HARDWARE=1 \
PERF_ENGINE=mlc \
PERF_MODEL_ID=Hermes-3-Llama-3.2-3B-q4f32_1-MLC \
PERF_TTS_MODEL_PATH=https://storage.1ink.us/tts/onnx \
npm run perf:ci
```

For CPU responsiveness testing use `PERF_ENGINE=transformers` and
`PERF_MODEL_ID=Qwen2.5-0.5B-Instruct-ONNX`. That explicitly forces WASM rather
than silently taking a WebGPU path. Main-thread long tasks exceeding 200 ms
during CPU initialization/generation fail the inference suite. Throughput must
come from real generation measurements; missing token usage fails rather than
substituting stream-chunk counts.

The workflow supports a trusted self-hosted `jokesters-perf-gpu` runner via
manual dispatch. **Ordinary hosted runs intentionally fail for absent real
inference prerequisites**, rather than declaring mock/skip results green.
Provisioning and actual hardware evidence remain release prerequisites; these
code changes do not constitute a measured hardware performance claim.

## Evidence and long sessions

The JSON report includes browser/version/platform, exposed hardware concurrency
and memory hints, renderer and available WebGPU adapter information, long-task
entries, measured JS heap samples, CDP metrics, and cold/warm transfer records.
Memory hints are not measured device RAM. CDP/page JS heap is not total browser
process, worker WASM, or GPU memory.

The warm visit reuses the same browser profile and reloads the benchmark entry
only; it does not prove a full application/model second-launch cache invariant.
Application startup transfer evidence is a separate smoke-test concern.

```sh
PERF_RENDER_DURATION_MS=1800000 PERF_TIMEOUT_MS=2400000 \
  npm run perf:full
```

This configures 30 minutes of rendering/heap sampling followed by the inference
workload. It is not labelled a 30-minute continuous conversation workload.

## Proving failure

```sh
npm test -- tests/unit/performanceGate.test.ts
npm run perf -- --duration=quick --inject-failure=fps
```

The second command must exit nonzero. Workflow dispatch also exposes failure
injection for each suite. Regression tests cover absent/failed/skipped suites,
invalid and empty measurements, execution violations, production/isolation
requirements, and the slow-tail FPS aggregation.

Bundle bytes are independently enforced by `npm run build && npm run
budget:check`; see `perf-budget.json`. Never relax a budget to conceal a
regression without separately documenting and reviewing the change.

The production launch smoke additionally measures **all CDP encoded network
bytes until the Load button is visible and enabled**, including immediately
fetched dynamic imports. `perf-budget.json`'s `thresholds.startupTransfer.max`
starts at 1 MB, subject to independently recorded production measurements. This
is a runtime transfer boundary, distinct from `check-bundle-budget`'s static
initial import graph and its gzipped artifact bytes.
