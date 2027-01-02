# Changelog

## 1.0.0 (unreleased)

First versioned release.

### Features

- Five performers (three on by default) with Supertonic voices, lip-sync and Three.js avatars
- MLC WebLLM, llama.cpp WASM, Transformers.js and optional API engines; CPU/WASM fallback without WebGPU
- 100+ Director modes, cast editor, stage kits, show music, clip recording
- Script Player, local party mode, personality records and user impersonation
- Uno Secundo: the double speaks in the viewer's own voice, cloned on the device from a 5 s sample

### Release hardening

- Production builds write `version.json` and drop development files and stale compressed twins
- Single SFTP deploy path that verifies every remote hash and removes stale files
- `npm run smoke` browser checks against a local build or a deployed URL
- Cross-origin isolation, configurable base path, app-specific service worker scope
- Show screen controls are clickable and the Load button is reachable on short screens
- Voice download uses an idle timeout; two unpublished Vicuna presets removed
- New name, icons and metadata; recovery panel instead of raw error text

### Known issues

- Offline use does not work: nothing is precached, although the console says it is ready
- "Clear cache" deletes every Cache Storage entry on the origin, including other apps'
- Transformers.js (CPU) inference runs on the main thread and freezes the page while generating
- No recovery message when the WebGL context is lost
- The performance CI job passes even when benchmarks crash; FPS, memory and latency are unmeasured
- Layout, touch-target size and accessibility work (#453) is only partly done
- The WebGPU/MLC path has no recorded test on real hardware
- `npm audit`: `protobufjs` advisory through `onnxruntime-web` (see `docs/RELEASE_BUILD.md`)
