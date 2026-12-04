import { initAudioEngineWithFailover } from '../audio/ttsFailover'
import { isSoftwareGlRenderer, LOADING_RENDER_FPS, SOFTWARE_RENDER_FPS } from '../visuals/renderBudget'
import type * as webllm from '@mlc-ai/web-llm'
import { GroupChatManager } from '../GroupChatManager'
import { Stage } from '../visuals/Stage'
import { getRequestedRendererMode, isWebGPUAvailable } from '../visuals/rendererMode'
import { LipSync } from '../visuals/LipSync'
import { loadDeviceSnapshot, readAvatarTierEnv, readGlRendererString, selectAvatarTier } from '../visuals/avatarTier'
import { bundledAvatarUrl } from '../visuals/avatarManifest'
import { hasStoredCast } from '../cast/castKeys'
import { AudioEngine } from '../audio/AudioEngine'
import type { TtsEngine } from '../audio/AudioEngine'
import { OptimizedAudioEngineAdapter } from '../audio/OptimizedAudioEngineAdapter'
import { SpeechQueue } from '../audio/SpeechQueue'
import { SfxManager } from '../audio/SfxManager'
import { ShowAudioBus } from '../audio/showAudioBus'
import { MusicEngine } from '../audio/MusicEngine'
import { ShowMusic } from '../audio/ShowMusic'
import { MemoryManager } from '../Director/MemoryManager'
import type { Scope } from '../utils/lifecycle'
import type { AppServices } from './services'
import { createDefaultRoster } from '../cast/defaultCast'
import { MAIN_PANEL_AUTH_FORM, wireHfAuthForm } from '../ui/dashboard'
import { getAppTemplate } from './appTemplate'
import { wireModelPicker } from './modelPicker'
import { setProgress, setInputsEnabled, showVoiceOfflineBanner, showWasmFallbackBanner } from './loadingUi'
import { classifyInitProgress, formatLoadStatus } from './loadProgress'
import { renderInitErrorPanel } from './errorPanel'
import { setReadyStatus, updateCpuModeBadge, updateVRAMInfoBar } from './statusBar'
import { wireSceneController } from './sceneController'
import { saveSuccessfulLaunch } from './modelGuide'
import { consumeWasmFallbackWarning } from '../config/loadFailover'
import { wireRunRecovery } from './runRecovery'

type AppInitState = 'BOOTING' | 'AUDIO' | 'MODEL' | 'FINALIZING' | 'READY' | 'ERROR'

export { setupServiceWorker } from './serviceWorkerSetup'

export interface InitAppHooks {
  /** Called with the run's services once they exist, and with `null` when the run is disposed. */
  onServices?: (services: AppServices | null) => void
}

/**
 * Boots one app run inside a child of `parent`. Every service, listener, timer
 * and render loop the run creates is owned by that child scope; the error
 * panel's retry disposes it before starting a fresh run, so retries never
 * stack rAF loops, AudioContexts, engines or listeners.
 */
export async function initApp(parent: Scope, hooks: InitAppHooks = {}): Promise<void> {
  const run = parent.child()
  const app = document.querySelector<HTMLDivElement>('#app')!

  let currentInitState: AppInitState = 'BOOTING'
  console.log(currentInitState)

  app.innerHTML = getAppTemplate()

  try {
    const launchConfig = await wireModelPicker()
    if (run.disposed) return

    const canvas = document.getElementById('scene') as HTMLCanvasElement
    const loadingDiv = document.getElementById('loading')!
    const chatContainer = document.getElementById('chat-container')!
    const userInput = document.getElementById('user-input') as HTMLInputElement

    const { selectedModelId, preferredContext, vramConfig, chosenMaxTokens, enginePreference } = launchConfig

    // Remember attempt so OOM panel can step down to a smaller blessed model
    try {
      sessionStorage.setItem('jokesters-last-attempt-model', selectedModelId)
    } catch { /* ignore */ }

    setInputsEnabled(false)
    const suppressGpuCascadeRejections = (event: PromiseRejectionEvent) => {
      if (GroupChatManager.getErrorCategory(event.reason) === 'oom') {
        event.preventDefault()
        console.warn('[GPU] OOM cascade rejection suppressed:', event.reason)
      }
    }
    run.listen(window, 'unhandledrejection', suppressGpuCascadeRejections)

    // Fresh roster per run: the cast applier and GroupChatManager mutate it in place.
    const agents = createDefaultRoster()
    const memoryManager = new MemoryManager()
    run.add(() => memoryManager.dispose())
    // The settings panel's HF form is part of the per-run template.
    wireHfAuthForm(run, MAIN_PANEL_AUTH_FORM, () => memoryManager)
    void memoryManager.fetchPreviousEpisodeSummaries();

    // Custom cast (names, personas, voices, optional agents) applies to the shared roster
    // before the manager exists. Loaded lazily — no stored cast means no zod, no editor code.
    const storedCast = hasStoredCast()
      ? await import('../cast/castBoot').then((m) => m.applyStoredCastToRoster(agents)).catch((err) => {
          console.warn('[Cast] could not apply stored cast:', err)
          return null
        })
      : null
    if (run.disposed) return

    const groupChatManager = new GroupChatManager(agents)
    run.add(() => groupChatManager.terminate())
    groupChatManager.setVRAMConfig(vramConfig)
    groupChatManager.setMaxTokensPerTurn(chosenMaxTokens)

    // Worker-based synthesis (phoneme cache + viseme lookahead) is the default TTS
    // engine; append ?legacyAudio to the URL to force the old main-thread engine
    // for one release if the optimized path regresses on a given device.
    const useLegacyAudio = new URLSearchParams(window.location.search).has('legacyAudio')
    const audioEngine: TtsEngine = useLegacyAudio ? new AudioEngine() : new OptimizedAudioEngineAdapter()
    if (useLegacyAudio) {
      console.log('[Audio] ?legacyAudio present — using legacy main-thread AudioEngine')
    }
    run.add(() => audioEngine.dispose?.())
    const speechQueue = new SpeechQueue(audioEngine)
    // Closes the run's AudioContext (LIFO: after bus/SFX/music/stage disconnect).
    run.add(() => speechQueue.dispose())
    const recovery = wireRunRecovery(run, {
      isReady: () => currentInitState === 'READY',
      setInputsEnabled,
      stopPlayback: () => {
        for (const id of ['stop-improv-btn', 'stop-replay-btn']) {
          const button = document.getElementById(id) as HTMLButtonElement | null
          if (button && button.style.display !== 'none' && !button.disabled) button.click()
        }
        speechQueue.stop()
        void groupChatManager.interrupt().catch((error: unknown) => console.warn('[Recovery] Interrupt failed:', error))
      },
    })

    const requestedRenderer = getRequestedRendererMode()
    let stage: Stage
    let glRenderer: string | null = null
    if (requestedRenderer === 'webgpu' && isWebGPUAvailable()) {
      console.log('[Renderer] WebGPU scene rendering requested (opt-in). WebLLM shares the GPU — prefer high-VRAM devices.')
      stage = new Stage(canvas, { rendererMode: 'webgpu', scope: run, onRecoveryStateChange: recovery.onStageStateChange })
    } else {
      if (requestedRenderer === 'webgpu') {
        console.warn('[Renderer] WebGPU rendering requested but navigator.gpu is unavailable — using WebGL2.')
      }
      const gl = canvas.getContext('webgl2', { alpha: true, antialias: true })
      if (!gl) {
        throw new Error('WebGL 2 is not supported or is disabled in this environment.')
      }
      glRenderer = readGlRendererString(gl as WebGL2RenderingContext)
      stage = new Stage(canvas, { context: gl as WebGLRenderingContext, rendererMode: 'webgl', scope: run, onRecoveryStateChange: recovery.onStageStateChange })
    }
    const activeRenderer = await stage.initRenderer()
    if (run.disposed) return
    console.log(`[Renderer] Active 3D renderer: ${activeRenderer.toUpperCase()} · LLM inference: WebGPU (independent)`)

    const lipSync = new LipSync(speechQueue.getAudioContext())
    // TTS → ttsGain → analyser → master bus → speakers (+ recording tap). SFX and music join
    // the same master bus, so a recorded clip hears exactly what the audience hears.
    const audioCtx = speechQueue.getAudioContext()
    const audioBus = new ShowAudioBus(audioCtx)
    run.add(() => audioBus.dispose())
    speechQueue.setDestination(lipSync.analyser)
    lipSync.analyser.connect(audioBus.master)
    stage.setLipSync(lipSync)
    // Phoneme timing + audible clock → viseme-accurate mouths (loudness is the fallback).
    stage.setAudioClock(() => speechQueue.getAudioContext().currentTime)
    speechQueue.onUtteranceStart((e) => stage.beginUtterance(e))
    speechQueue.onUtteranceEnd(() => stage.endUtterance())
    // Software rasterizers (SwiftShader/llvmpipe, CI runners) get a hard frame cap, and
    // every renderer drops to a trickle while the model loads.
    const softwareGl = isSoftwareGlRenderer(glRenderer)
    const steadyFps = softwareGl ? SOFTWARE_RENDER_FPS : 0
    stage.setMaxFps(LOADING_RENDER_FPS)
    stage.render()

    // VRM avatars on capable GPUs; low tiers keep the primitive capsule actors. Loads in the
    // background — each agent swaps in as its model arrives, and a failure leaves the capsule.
    const avatarTier = selectAvatarTier(readAvatarTierEnv(loadDeviceSnapshot(), glRenderer))
    console.log(`[Avatars] tier=${avatarTier.tier} (${avatarTier.reason})`)
    if (storedCast) {
      // The cast decides per slot: uploads/URLs load on any tier, defaults follow the tier.
      void import('../cast/castBoot')
        .then((m) => m.applyStoredCastAvatars(storedCast, stage, avatarTier.tier))
        .then(({ loaded, failed }) => {
          console.log(`[Avatars] cast avatars loaded: ${loaded.join(', ') || 'none'}${failed.length ? ` · failed: ${failed.map((f) => f.id).join(', ')}` : ''}`)
        })
        .catch((err) => console.warn('[Avatars] cast avatars failed:', err))
    } else if (avatarTier.tier === 'vrm') {
      void stage.useVrmActors((id) => bundledAvatarUrl(id)).then(({ loaded, failed }) => {
        console.log(`[Avatars] VRM loaded: ${loaded.join(', ') || 'none'}${failed.length ? ` · kept primitive: ${failed.join(', ')}` : ''}`)
      })
    }

    const sfxManager = new SfxManager({ basePath: './sfx' })
    run.add(() => sfxManager.dispose())
    await sfxManager.init(audioCtx, speechQueue.getTtsGainNode(), audioBus.master)
    if (run.disposed) return
    sfxManager.setInterruptHandler(() => speechQueue.stop())

    // Show music: stingers per beat/act/tag, ducked under TTS (settings toggle, default on).
    const showMusic = new ShowMusic(new MusicEngine({ ctx: audioCtx, output: audioBus.master }))
    run.add(() => showMusic.dispose())
    showMusic.attachSpeech(speechQueue, () => lipSync.getVolume())

    const services: AppServices = {
      memoryManager,
      groupChatManager,
      audioEngine,
      speechQueue,
      audioBus,
      sfx: sfxManager,
      music: showMusic,
      stage,
      avatarTier: avatarTier.tier,
      clipRecorder: null,
    }
    hooks.onServices?.(services)
    run.add(() => hooks.onServices?.(null))

    currentInitState = 'BOOTING'
    setProgress('Setting up graphics...', 10)

    currentInitState = 'AUDIO'
    setProgress('Initializing Audio Engine...', 25)
    // TTS loads in parallel with the LLM: a slow or failed voice download never blocks it.
    const voicePromise = initAudioEngineWithFailover(audioEngine).catch(() => false)

    currentInitState = 'MODEL'
    setProgress(formatLoadStatus('Initializing LLM Engine...', 'rewrite'), 35)
    let progressStartTime = 0
    await groupChatManager.initialize((progress: webllm.InitProgressReport) => {
      if (run.disposed) return
      const percentage = 35 + Math.round(progress.progress * 55)
      const phase = classifyInitProgress(progress.text)
      let status = formatLoadStatus(progress.text, phase)
      if (progress.progress > 0.02 && progress.progress < 0.99) {
        if (progressStartTime === 0) progressStartTime = performance.now()
        const elapsedMs = performance.now() - progressStartTime
        const totalEstimatedMs = elapsedMs / progress.progress
        const remainingMs = totalEstimatedMs - elapsedMs
        const remainingSec = Math.max(0, Math.round(remainingMs / 1000))
        const mm = Math.floor(remainingSec / 60).toString().padStart(2, '0')
        const ss = (remainingSec % 60).toString().padStart(2, '0')
        status = `${status} · ~${mm}:${ss} remaining`
      }
      setProgress(status, percentage)
    }, selectedModelId, preferredContext, enginePreference)
    if (run.disposed) return

    setProgress('Waiting for voice...', 88)
    const voiceAvailable = await voicePromise
    if (run.disposed) return

    currentInitState = 'FINALIZING'
    setProgress(formatLoadStatus('Finalizing setup...', 'ready'), 90)

    currentInitState = 'READY'
    setReadyStatus(groupChatManager)

    // Persist successful launch for next visit (model + chat/VRAM opts)
    saveSuccessfulLaunch(launchConfig)

    loadingDiv.style.display = 'none'
    chatContainer.style.display = 'flex'

    if (!voiceAvailable) {
      showVoiceOfflineBanner()
    }
    const wasmWarning = consumeWasmFallbackWarning()
    if (wasmWarning) {
      showWasmFallbackBanner(wasmWarning)
    }

    setInputsEnabled(recovery.canInteract())
    // .chat-container is half-opacity + pointer-events:none until `.enabled` (style.css).
    chatContainer.classList.add('enabled')
    stage.setMaxFps(steadyFps)
    // The no-WebGPU notice belongs to the picker; once a CPU/GPU show is running it would
    // sit over the settings panel (the CPU badge already states the mode).
    document.getElementById('webgpu-error')?.classList.remove('visible')
    run.add(() => chatContainer.classList.remove('enabled'))
    userInput.focus()

    updateVRAMInfoBar(groupChatManager)
    updateCpuModeBadge(groupChatManager)

    wireSceneController({ agents, services, scope: run })
  } catch (error: unknown) {
    if (run.disposed) return
    currentInitState = 'ERROR'
    console.error('Initialization error:', error)
    await run.dispose()
    if (parent.disposed) return
    // Full re-init so model picker + OOM fallback session keys are honored. Tear the
    // failed run down first so nothing it created survives into the next attempt.
    let retrying = false
    renderInitErrorPanel(error, () => {
      if (retrying || parent.disposed) return
      retrying = true
      void initApp(parent, hooks)
    })
  }
}
