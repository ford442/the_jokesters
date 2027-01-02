# The Jokesters — Claude Development Guide

## Project Overview

A browser-based multi-agent comedy show powered by in-browser LLMs (MLC WebLLM / llama.cpp WASM /
Transformers.js / optional API), ONNX Supertonic TTS, and Three.js avatars with lip-sync and
procedural acting.

**5 performers, 3 on by default:** The Comedian, The Philosopher, The Scientist (always on — modes hard-code them);
Chad Vanderblock (Tech Bro) and Unit-734 (Robot) join the rotation when a cast card enables them.
The only roster is `src/cast/defaultCast.ts`.

## Tech Stack

| Layer | Technology |
|-------|-----------|
| LLM | `@mlc-ai/web-llm`, `@wllama/wllama`, `@huggingface/transformers`, optional OpenAI-compatible API |
| TTS | ONNX Runtime Web + Supertonic (`VPS_STORAGE_URL/tts/onnx`) |
| 3D | Three.js 0.170 (WebGL2 default; optional WebGPU renderer) |
| Build | Vite 7, TypeScript 5.9, ES2022 |

## Key files

```
src/
  app/bootstrap.ts          App init (one child Scope per attempt; retry disposes it), model load, SFX, scene wire-up
  app/services.ts           AppServices: the run's typed service container (no setShared*/getShared* singletons)
  utils/lifecycle.ts        Scope: listen/interval/timeout/raf/add/child/dispose (LIFO) — use instead of bare listeners/timers
  GroupChatManager.ts       LLM chat, history, prerenderTurns
  utils/contextBudget.ts    DynamicContextManager (token-budget message window)
  utils/vramOverrides.ts    Compiled-ctx clamp, prefill align, KV quant, sliding window
  llm/mlcEngineCreate.ts    CreateMLCEngine + device-lost race + OOM step-down
  llm/worker/               MLC Web Worker (default runtime; `?legacyLlm` = main thread)
  llm/engineSelection.ts    Adapter-aware engine choice + fallback order (MLC → Transformers → wllama → API)
  utils/dynamicContext.ts   Back-compat re-export barrel for the three above
  config/models.ts          Model registry (uses VPS_STORAGE_URL)
  config/blessedPresets.ts  Curated 5-model launch list
  app/modelGuide.ts         Guided onboarding recommendations
  Director/Director.ts      Scene orchestrator (100+ modes via registry); per-run tokens fence stop→restart
  Director/productionCard.ts  Episode beats / relationships / status / emotional arc / genre shift / secrets / guest → productionPrompt.ts hiddenInstruction
  comedy/comedySamplingPlan.ts  Per-turn sampling tweaks from act + callback heat
  audio/voiceMap.ts         Canonical agent → voice style map
  prerender/                Adaptive LLM+TTS prerender coordinator
  audio/SfxManager.ts       Whitelisted SFX
  utils/vpsStorageUrl.ts    Canonical storage host (+ Vite env override)
  utils/dualDomainStripe.ts Dual-domain Range striping (SW + PDM planner)
  config/loadFailover.ts    Vicuna VPS → HF Hub source selection
  visuals/kits/             Stage kits (public/sets/*.glb), camera director, whitelisted props
  visuals/Stage.ts          Three.js stage + 5 actors (capsule `Actor` or `VrmActor`, both `StageActor`)
  visuals/VrmActor.ts       VRM avatar: viseme vowels, emotions, blink, gaze (lazy chunk)
  visuals/mouth.ts          Viseme → mouth frame (coarticulation, loudness fallback)
  audio/visemeTiming.ts     Text → timed visemes, shared by TTS worker + main thread
  audio/MusicEngine.ts      Show music: stingers per kit palette, TTS-ducked (ShowMusic.ts)
  audio/showAudioBus.ts     Master bus (TTS + SFX + music) + recording tap
  recording/ClipRecorder.ts Rolling "clip last 30 s" (WebM ring / WebCodecs+mp4-muxer MP4)
  cast/                     Cast editor: card schema (zod), apply, IndexedDB avatars
  party/                    Party mode (#307): local votes (partyVotes), PartySession (turn-boundary directive + human slot), live-session snapshot (sceneState.live)
  app/partyPanel.ts         Party panel UI: vote buttons, "my turn", save/resume live session
  script/                   Script Player boot path (`?mode=script`, `?script=<url>`): zod packet → episode → replayEpisode, no LLM
  viewer/                   The show's eyes/ears: ViewerSenses (webcam snap / upload / speech recognition / voice sample), ViewerHub (`callbacks.viewer`), Uno Secundo profile (zod, local IndexedDB only; `neural` = face/voice/persona embeddings)
  viewer/embeddings/        Lazy face (YuNet+SFace) + speaker (WeSpeaker) embeddings in an ORT worker; weights on `VPS_STORAGE_URL/viewer-embeddings`; missing weights = no face check, show goes on
  viewer/DoubleVoice.ts     How the double sounds: nearest Supertonic style + pitch/speed (`voiceFx` in audio/voiceMap.ts, applied in SpeechQueue), cloned while held
  viewer/cloning/           Lazy OpenVoice V2 tone converter in an ORT worker; weights on `VPS_STORAGE_URL/voice-clone`; missing/slow = tuned style (docs/VOICE_CLONING_SPIKE.md)
  app/viewerUi.ts           Viewer bar under the chat log: 📷 / 🖼 / 🎤 / 🎙 voice sample (re-record, ▶ preview; never from files) / profile meter / Forget me; mic finals send like typed chat
  Director/modes/UnoSecundoMode.ts  `uno_secundo`: cast interviews + looks at the viewer, then the viewer's double joins as a sixth speaker
  cast/defaultCast.ts       The one roster: 5 shipped agents, default-on trio, persona suffix
  personality/              Personality records: style features → brain_viz profile + 32³ seed (docs/PERSONALITY_RECORDS.md); user impersonation mode
  ui/dashboard/             Cloud dashboard modal: auth / history / deltas / sync / analytics (DOM via h(), no innerHTML)
```

Avatars, show music, clips and cast cards: [docs/SHOW_PRODUCTION.md](./docs/SHOW_PRODUCTION.md).

## Model hosting

- **Canonical origin:** `https://storage.1ink.us` (`VPS_STORAGE_ORIGIN` in `src/utils/vpsStorageUrl.ts`)
- **Override:** `VITE_VPS_STORAGE_ORIGIN` (see `.env.example`)
- **Mirror:** `storage.noahcohn.com` — SW dual-domain Range striping + failover; do not hardcode new app paths to the mirror
- **HF Hub failover:** Vicuna `network`/`config` retries once to `ford442/vicuna-7b-q4f32-webllm` (`src/config/loadFailover.ts`)
- Weights download at runtime and cache in the browser (Cache API / IndexedDB)

## Guided launch UX

Cold start probes WebGPU / f16 / VRAM, recommends primary + safe fallback from blessed presets,
shows download size estimate, persists last successful launch, and OOM panel can step down models.

**No WebGPU adapter (`requestAdapter() === null`):** never a blocking overlay. Qwen 2.5 0.5B (Transformers.js, `device: 'wasm'`,
`q4` — `resolveTransformersDtype` downgrades `q4f16`/`fp16`) is preselected; llama.cpp GGUF stays selectable. Every CPU/WASM run
shows the explicit `🐢 CPU/WASM mode — slower` badge (`CPU_MODE_BADGE_TEXT`; picker `#launch-cpu-badge`, status bar `#cpu-mode-badge`,
ready line) — fallback is explicit, never silent. Decision helpers: `isCpuWasmRuntime` / `willRunOnCpu` in `src/llm/engineSelection.ts`.

## Development

```bash
npm ci
npm run dev          # http://localhost:5173
npm run typecheck    # tsc -b: src, service worker, vite.config.ts, tests (required before commit)
npm run lint         # ESLint (typescript-eslint, type-aware); `npm run lint:ci` also ratchets explicit `any`
npm run registry:check  # generated mode registry matches src/Director/modes (regenerate: node scripts/generate-mode-registry.mjs)
npm test             # Vitest unit tests
npm run test:coverage:ci  # coverage over src/** + soft ratchet (scripts/coverage-baseline.json; `coverage:update`)
npm run build        # tsc -b + vite → dist/
npm run budget:check  # bundle/dist byte budgets from perf-budget.json (after build)
npm run perf:quick
./scripts/build-webllm.sh   # custom web-llm (optional)
```

### TypeScript policy

- `strict: true` is on.
- `noUnusedLocals` / `noUnusedParameters` are currently **`false`** in `tsconfig.base.json` (legacy debt).
  Prefer not introducing new unused symbols; do not claim they are compiler-enforced until flipped on.
- PWA types: `/// <reference types="vite-plugin-pwa/client" />` in `src/vite-env.d.ts` — requires
  `npm ci` so `vite-plugin-pwa` is installed. Do **not** put `"types": ["vite-plugin-pwa/client"]`
  alone in `tsconfig.json`.

### Lifecycle rules

- Long-lived listeners/timers/rAF go through a `Scope` (`src/utils/lifecycle.ts`). ESLint bans bare
  `setInterval` and `window.addEventListener` in `src/app`, `src/visuals`, `src/Director`.
- Services that hold workers, AudioContexts, GPU resources or timers need a `dispose()` registered with
  the owning scope (`run.add(...)` in `initApp`).
- Mode loops should check `ctx.isRunning()` / `ctx.signal` — both turn false once a newer scene starts.

## Common errors

| Error | Fix |
|-------|-----|
| `ExitStatus: exit(1)` | Wrong WASM for model / GPU OOM — pass `appConfig`; use q4f16/q4f32 appropriately |
| `No WebGPU adapter` | Chrome/Edge 113+ with HW accel; or use llama.cpp blessed preset (`CPU_WASM_SWITCH`) |
| Model 404 `/resolve/main/` | VPS rewrites must be installed (`installVpsStorageRewrites`) |

## Known issues / blockers

- Repo gets pushed to by many parallel automated branches (`jules-*`, `claude/*`, `checkin-sprint-*`). `git pull --ff-only` before starting — this checkout was found 20 commits behind on 2026-09-07 with no local changes, which had made two already-fixed "file too big" issues (`registryCatalog.ts`, `DreamModes_Sentient.ts`, now barrels over `.partN.ts` files — edit the parts / `scripts/generate-mode-registry.mjs`, not the barrels) look unresolved.
- The seven ad-hoc `patch_*.py` regex scripts that used to sit at the repo root now live in `scripts/archive/obsolete/` with a do-not-run README. They are historical records only — their hardcoded paths and regexes no longer match current source (notably the split `dynamicContext.ts`) and running one will corrupt files.

## Deployment

```bash
export DEPLOY_USER=...
export DEPLOY_KEY=~/.ssh/id_ed25519   # preferred; never commit
npm run deploy:dry                   # build + dry-run
npm run deploy                       # build + upload
```

See `docs/DEPLOY_CHECKLIST.md` and `scripts/README.md`. Secrets only via env / Actions secrets.

## Roadmap

Strategic plans: [docs/ROADMAP.md](./docs/ROADMAP.md).  
`agent_plan.md` is a stub pointing here — not a living mode checklist.

## Native C++ / compile work

**Default: do not.** This is a TypeScript browser app; C++ only arrives as prebuilt WASM
(MLC `model_lib`, wllama, onnxruntime-web). See **[docs/adr/0001-native-cpp-boundary.md](./docs/adr/0001-native-cpp-boundary.md)**.

Official compile path when peak VRAM needs a smaller baked context:
- `scripts/build-vicuna-wasm.sh` / CI `build-vicuna-wasm.yml`
- Colab: `public/Jokesters_WebLLM_Compile.ipynb`

## New Director modes

**Quality bar (P0):** [docs/MODE_QUALITY_BAR.md](./docs/MODE_QUALITY_BAR.md) — registry + ModeContext/comedy + metadata + non-duplicate premise.  
Prefer fixing humor on an existing mode. Low-effort mode spam may be closed. See [CONTRIBUTING.md](./CONTRIBUTING.md).
