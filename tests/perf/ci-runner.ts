#!/usr/bin/env node
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { preview } from 'vite';
import { chromium } from 'playwright';
import { calculateGate, REQUIRED_SUITES, type BrowserReport } from './strictResults';
import { sanitizeEvidence, sanitizeNetworkText, sanitizeNetworkUrl } from './networkEvidence';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const artifactDir = path.join(root, 'release-evidence/perf-dist');
const report: BrowserReport = { environment: {}, suites: {}, errors: [] };
let output = path.join(root, 'perf-results.json');

async function main(): Promise<void> {
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let server: Awaited<ReturnType<typeof preview>> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    let duration: 'quick' | 'ci' | 'full' = 'ci';
    let format = 'console';
    let thresholdsPath = path.join(root, 'perf-budget.json');
    let injectFailure: string | undefined;
    for (const arg of process.argv.slice(2)) {
      const [key, ...parts] = arg.split('=');
      const value = parts.join('=');
      if (key === '--output' && value) output = path.resolve(root, value);
      else if (key === '--duration' && ['quick', 'ci', 'full'].includes(value)) duration = value as typeof duration;
      else if (key === '--format' && ['json', 'console'].includes(value)) format = value;
      else if (key === '--thresholds' && value) thresholdsPath = path.resolve(root, value);
      else if (key === '--inject-failure' && REQUIRED_SUITES.some(name => name === value)) injectFailure = value;
      else throw new Error(`Unknown/invalid argument ${arg}; all four suites are mandatory (no --skip flags)`);
    }
    await access(path.join(artifactDir, 'tests/perf/browser-runner.html'));
    const budget = JSON.parse(await readFile(thresholdsPath, 'utf8')).thresholds;
    const thresholds = {
      fps: budget.fps.min, memory: budget.memoryLeak.maxHeapGrowthMB,
      tts: budget.ttsLatency.max, llm: budget.llmTokensPerSec.min,
    };
    const engine = process.env.PERF_ENGINE ?? 'mlc';
    if (engine !== 'mlc' && engine !== 'transformers') throw new Error('PERF_ENGINE must be mlc or transformers (CPU/WASM)');
    const renderDurationMs = process.env.PERF_RENDER_DURATION_MS === undefined ? undefined : Number(process.env.PERF_RENDER_DURATION_MS);
    if (renderDurationMs !== undefined && (!Number.isFinite(renderDurationMs) || renderDurationMs < 1000)) {
      throw new Error('PERF_RENDER_DURATION_MS must be at least 1000');
    }
    if (Object.values(thresholds).some(value => typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
      throw new Error('Invalid performance thresholds');
    }
    // PERF_BENCHMARK=1 adds an entry to the application's actual production
    // graph. Never build or measure a separate source-only/dev-server version.
    server = await preview({
      root, logLevel: 'warn',
      build: { outDir: artifactDir },
      preview: {
        host: '127.0.0.1', port: 4179, strictPort: true,
        headers: {
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'credentialless',
        },
      },
    });
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PERF_BROWSER_EXECUTABLE || undefined,
      args: [
        '--enable-precise-memory-info',
        ...(process.env.PERF_SOFTWARE_RENDERING === '1' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : []),
      ],
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Performance.enable');
    let visit = 'cold benchmark + workloads';
    const transfers: Array<Record<string, unknown>> = [];
    const requests = new Map<string, Record<string, unknown>>();
    cdp.on('Network.responseReceived', event => {
      requests.set(event.requestId, {
        visit, url: sanitizeNetworkUrl(event.response.url), status: event.response.status,
        fromDiskCache: event.response.fromDiskCache ?? false,
        fromServiceWorker: event.response.fromServiceWorker ?? false,
      });
    });
    cdp.on('Network.loadingFinished', event => {
      const response = requests.get(event.requestId);
      if (response) transfers.push({ ...response, encodedDataLength: event.encodedDataLength });
    });
    page.on('pageerror', error => report.errors.push(sanitizeNetworkText(`Uncaught browser error: ${error.message}`)));
    page.on('console', message => {
      if (message.type() === 'error') report.errors.push(sanitizeNetworkText(`Browser console: ${message.text()}`));
    });
    page.on('requestfailed', request => report.errors.push(sanitizeNetworkText(`Request failed: ${request.url()} (${request.failure()?.errorText})`)));
    page.on('response', response => {
      if (response.status() >= 400) report.errors.push(`HTTP ${response.status()}: ${sanitizeNetworkUrl(response.url())}`);
    });
    const benchmarkUrl = new URL(`${server.config.base}tests/perf/browser-runner.html`, 'http://127.0.0.1:4179');
    const response = await page.goto(benchmarkUrl.href, { waitUntil: 'load' });
    if (!response?.ok()) throw new Error('Production benchmark entry did not load');
    await page.waitForFunction(() => typeof window.runPerformanceGate === 'function', { timeout: 30_000 });
    const timeoutMs = Number(process.env.PERF_TIMEOUT_MS ?? 1_200_000);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('PERF_TIMEOUT_MS must be positive');
    const result = await Promise.race([
      page.evaluate(options => window.runPerformanceGate(options), {
        duration, hardware: process.env.PERF_HARDWARE === '1', engine: engine as 'mlc' | 'transformers', renderDurationMs,
        modelId: process.env.PERF_MODEL_ID ?? '',
        ttsModelPath: process.env.PERF_TTS_MODEL_PATH ?? '',
        injectFailure, thresholds,
      }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`Benchmark timed out after ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    report.environment = result.environment;
    report.suites = result.suites;
    report.errors.push(...result.errors);
    report.environment.duration = duration;
    report.environment.browserVersion = browser.version();
    report.environment.cdpMetrics = (await cdp.send('Performance.getMetrics')).metrics;
    report.environment.memoryLimitation = 'CDP JS heap/document metrics are not total browser process, worker WASM, or GPU memory';
    visit = 'warm benchmark entry only (not inference)';
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.runPerformanceGate === 'function', { timeout: 30_000 });
    report.environment.resourceTransfers = transfers;
    report.environment.warmVisitScope = 'Same browser profile, benchmark shell reload only; not a second application/model inference run';
    if (format !== 'json') console.log('Production browser measurements:', sanitizeEvidence(report.suites));
  } catch (error) {
    report.errors.push(String(error));
  } finally {
    if (timeout) clearTimeout(timeout);
    try { await browser?.close(); } catch (error) { report.errors.push(`Browser cleanup: ${error}`); }
    try {
      if (server) await new Promise<void>((resolve, reject) => server!.httpServer.close(error => error ? reject(error) : resolve()));
    } catch (error) { report.errors.push(`Server cleanup: ${error}`); }
    const result = sanitizeEvidence({ ...report, ...calculateGate(report), timestamp: new Date().toISOString() });
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = calculateGate(report).passed ? 0 : 1;
  }
}

void main().catch(error => { console.error(sanitizeNetworkText(String(error))); process.exitCode = 1; });
