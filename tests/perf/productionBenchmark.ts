import { calculateGate, percentile, type BrowserReport, type Measurement, type SuiteName } from './strictResults';
import type { LLMEngine } from '../../src/llm/LLMEngine';

interface WorkloadOptions {
  duration: 'quick' | 'ci' | 'full';
  hardware: boolean;
  engine: 'mlc' | 'transformers';
  renderDurationMs?: number;
  modelId: string;
  ttsModelPath: string;
  injectFailure?: string;
  thresholds: { fps: number; memory: number; tts: number; llm: number };
}

declare global {
  interface Window {
    runPerformanceGate: (options: WorkloadOptions) => Promise<BrowserReport>;
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

window.runPerformanceGate = async options => {
  const report: BrowserReport = {
    environment: {
      productionBuild: import.meta.env.PROD,
      crossOriginIsolated,
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemoryGB: (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null,
      hardwareRequested: options.hardware,
      requestedEngine: options.engine,
      thresholds: options.thresholds,
    },
    suites: {},
    errors: [],
  };
  const longTasks: Array<{ startTime: number; duration: number }> = [];
  const observeLongTask = (entries: PerformanceEntry[]) => {
    for (const entry of entries) longTasks.push({ startTime: entry.startTime, duration: entry.duration });
  };
  const observer = PerformanceObserver.supportedEntryTypes.includes('longtask')
    ? new PerformanceObserver(list => observeLongTask(list.getEntries())) : undefined;
  observer?.observe({ type: 'longtask', buffered: true });
  report.environment.longTaskApiAvailable = Boolean(observer);
  const measure = async (name: SuiteName, workload: () => Promise<Measurement>) => {
    try {
      if (options.injectFailure === name) throw new Error(`Injected ${name} failure`);
      report.suites[name] = await workload();
    } catch (error) {
      report.suites[name] = {
        status: 'failed', passed: false, samples: 0, workload: name, error: String(error),
      };
    }
  };
  const durationMs = options.renderDurationMs ?? { quick: 30_000, ci: 60_000, full: 300_000 }[options.duration];
  report.environment.renderDurationMs = durationMs;
  const readHeapMB = () => {
    const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    if (!memory || !Number.isFinite(memory.usedJSHeapSize) || memory.usedJSHeapSize <= 0) {
      throw new Error('Chromium performance.memory unavailable; memory is not skippable');
    }
    return memory.usedJSHeapSize / 1024 / 1024;
  };
  await measure('fps', async () => {
    const canvas = document.querySelector<HTMLCanvasElement>('#stage')!;
    const gl = canvas.getContext('webgl2');
    if (!gl) throw new Error('Real WebGL2 context unavailable');
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    report.environment.renderer = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    report.environment.graphicsNote = 'Browser renderer measurement; software renderers are not hardware GPU results';
    const { Stage } = await import('../../src/visuals/Stage');
    const stage = new Stage(canvas);
    try {
      await stage.initRenderer();
      stage.render();
      await sleep(2000);
      let baseline: number | undefined;
      const heapSamples: Array<{ atMs: number; heapMB: number }> = [];
      try { baseline = readHeapMB(); } catch (error) { report.errors.push(String(error)); }
      const frames: number[] = [];
      let previous = performance.now();
      const start = previous;
      while (performance.now() - start < durationMs) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const now = performance.now();
        frames.push(1000 / (now - previous));
        previous = now;
        stage.setActiveActor(['comedian', 'scientist', 'philosopher'][Math.floor((now - start) / 3000) % 3]);
        if (baseline !== undefined && (!heapSamples.length || now - heapSamples[heapSamples.length - 1].atMs >= 1000)) {
          heapSamples.push({ atMs: now, heapMB: readHeapMB() });
        }
        if (gl.isContextLost()) throw new Error('WebGL context lost during benchmark');
        if (document.hidden) throw new Error('Benchmark tab hidden; rAF measurements invalid');
      }
      if (baseline !== undefined) {
        const growth = readHeapMB() - baseline;
        report.environment.renderHeapSamples = heapSamples;
        report.suites.memory = {
          status: 'measured', samples: heapSamples.length, value: growth, passed: growth <= options.thresholds.memory,
          workload: 'Chromium JS heap growth during real Stage rendering (not GPU memory or a full-app leak proof)',
        };
      }
      const value = percentile(frames, 0.05);
      return {
        status: 'measured', samples: frames.length, value, passed: value >= options.thresholds.fps,
        workload: 'Stage rendering, 1280x720 canvas, rotating active actors; fifth-percentile FPS',
      };
    } finally {
      await stage.dispose();
    }
  });
  if (options.injectFailure === 'memory') {
    report.suites.memory = { status: 'failed', passed: false, samples: 0, workload: 'memory', error: 'Injected memory failure' };
  }
  await measure('tts', async () => {
    if (!options.hardware) throw new Error('TTS prerequisites absent: opt in with PERF_HARDWARE=1 and reachable real Supertonic models');
    const { OptimizedAudioEngineAdapter } = await import('../../src/audio/OptimizedAudioEngineAdapter');
    if (!options.ttsModelPath) throw new Error('PERF_TTS_MODEL_PATH must point to reachable real Supertonic ONNX assets');
    const engine = new OptimizedAudioEngineAdapter();
    try {
      await engine.init(options.ttsModelPath);
      const samples: number[] = [];
      const count = options.duration === 'full' ? 100 : options.duration === 'ci' ? 50 : 20;
      for (let i = -1; i < count; i++) {
        const start = performance.now();
        const result = await engine.synthesize(`Performance sample ${i + 2}: the comedian measures a real voice.`, 'comedian', { steps: 10 });
        if (!result.audioData.length || !result.audioData.every(Number.isFinite) || !result.audioData.some(value => value !== 0)) {
          throw new Error('Synthesis did not produce finite non-silent audio');
        }
        if (i >= 0) samples.push(performance.now() - start);
      }
      const value = percentile(samples, 0.95);
      return { status: 'measured', passed: value <= options.thresholds.tts, samples: samples.length, value, workload: 'Real Supertonic worker synthesis, one warmup, unique phrases, 10 diffusion steps, no playback' };
    } finally { engine.dispose(); }
  });
  await measure('llm', async () => {
    if (!options.hardware) throw new Error('LLM prerequisites absent: opt in with PERF_HARDWARE=1 and a reachable real PERF_MODEL_ID');
    if (options.engine === 'mlc') {
      const adapter = await navigator.gpu?.requestAdapter();
      if (!adapter) throw new Error('No WebGPU adapter for real MLC workload');
      report.environment.webgpu = {
        vendor: adapter.info.vendor, architecture: adapter.info.architecture,
        device: adapter.info.device, description: adapter.info.description,
        features: [...adapter.features],
      };
    } else if (!observer) throw new Error('CPU responsiveness gate requires the Long Tasks API');
    const { getUnifiedModelById, TRANSFORMERS_MODELS } = await import('../../src/config/models');
    const model = getUnifiedModelById(options.modelId) ?? TRANSFORMERS_MODELS.find(model => model.id === options.modelId);
    if (!model || (options.engine === 'mlc' ? !model.mlc : !model.transformers)) {
      throw new Error(`PERF_MODEL_ID incompatible with ${options.engine}: ${options.modelId}`);
    }
    let engine: LLMEngine;
    if (options.engine === 'mlc') {
      const { MlcEngineAdapter } = await import('../../src/llm/MlcEngineAdapter');
      engine = new MlcEngineAdapter();
    } else {
      const { TransformersEngineAdapter } = await import('../../src/llm/TransformersEngineAdapter');
      engine = new TransformersEngineAdapter({ device: 'wasm' });
    }
    const workloadStart = performance.now();
    const heapBeforeInitMB = readHeapMB();
    let heapAfterInitMB: number | undefined;
    const completionTokens: number[] = [];
    try {
      await engine.initialize(model);
      report.environment.modelId = model.id;
      report.environment.llmEngine = engine.getEngineType();
      heapAfterInitMB = readHeapMB();
      const samples: number[] = [];
      const count = options.duration === 'full' ? 20 : options.duration === 'ci' ? 10 : 5;
      for (let i = -1; i < count; i++) {
        let tokens: number | undefined;
        let rate: number | undefined;
        let text = '';
        for await (const event of engine.chat([{ role: 'user', content: `Tell a short programming joke number ${i + 2}.` }], {
          max_tokens: 64,
          onUsage: usage => { tokens = usage.completionTokens; rate = usage.decodeTokPerSec; },
        })) text += typeof event === 'string' ? event : event.content;
        if (!text.trim() || !tokens || !Number.isInteger(tokens) || tokens <= 0 ||
            !rate || !Number.isFinite(rate) || rate <= 0) {
          throw new Error('Missing real engine completion token/decode measurements; stream chunks are not tokens');
        }
        if (i >= 0) {
          samples.push(rate);
          completionTokens.push(tokens);
        }
      }
      const value = samples.reduce((sum, sample) => sum + sample, 0) / samples.length;
      return {
        status: 'measured', passed: value >= options.thresholds.llm, samples: samples.length, value,
        workload: `${options.engine}: real model decode tokens/sec from generation token usage, one warmup, 64-token cap, mean`,
      };
    } finally {
      await sleep(100);
      if (observer) observeLongTask(observer.takeRecords());
      const workloadTasks = longTasks.filter(task => task.startTime >= workloadStart);
      const maxLongTaskMs = Math.max(0, ...workloadTasks.map(task => task.duration));
      report.environment.inference = {
        heapBeforeInitMB, heapAfterInitMB, heapAfterGenerationMB: readHeapMB(),
        memoryScope: 'Main-page JS heap only; worker/WASM/GPU memory is not included',
        maxLongTaskMs, longTasks: workloadTasks, completionTokens,
        throughputMetric: 'engine-reported generated-token decode tokens/sec',
      };
      if (options.engine === 'transformers' && maxLongTaskMs > 200) {
        report.errors.push(`CPU inference blocked the main thread: max long task ${maxLongTaskMs} ms > 200 ms`);
      }
      await engine.terminate();
    }
  });
  if (observer) {
    observeLongTask(observer.takeRecords());
    observer.disconnect();
  }
  report.environment.longTasks = longTasks;
  report.environment.maxLongTaskMs = Math.max(0, ...longTasks.map(task => task.duration));
  // Keep the browser and Node decision paths identical.
  return { ...report, ...calculateGate(report) };
};
