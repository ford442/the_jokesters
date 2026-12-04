import { describe, expect, it, vi } from 'vitest';
import { calculateGate, isCpuResponsive, percentile, REQUIRED_SUITES, type BrowserReport } from '../perf/strictResults';
import { runAllBenchmarks } from '../perf/index';
import { sanitizeEvidence, sanitizeNetworkText, sanitizeNetworkUrl } from '../perf/networkEvidence';

vi.mock('../perf/FPSBenchmark', () => ({
  FPSBenchmark: class {
    async init(): Promise<void> { throw new Error('Injected real benchmark execution failure'); }
  },
}));

function measuredReport(): BrowserReport {
  return {
    environment: { productionBuild: true, crossOriginIsolated: true },
    errors: [],
    suites: Object.fromEntries(REQUIRED_SUITES.map(name => [name, {
      status: 'measured', passed: true, samples: 20, value: 42, workload: 'test fixture, not a hardware result',
    }])),
  };
}

function signedFixtureUrl(pathname: string): string {
  const url = new URL(pathname, 'https://cdn.example');
  url.username = 'fixture-user';
  url.password = 'fixture-password';
  url.searchParams.set('signature', 'fixture-signature');
  url.hash = 'fixture-fragment';
  return url.href;
}

describe('fail-closed performance result calculation', () => {
  it('passes only complete measurements without violations', () => {
    expect(calculateGate(measuredReport())).toEqual({ passed: true, violations: [] });
  });

  describe('public network evidence redaction', () => {
    it('removes userinfo, signed query parameters and fragments from transfer URLs', () => {
      expect(sanitizeNetworkUrl(signedFixtureUrl('/model')))
        .toBe('https://cdn.example/model');
      expect(sanitizeNetworkUrl('not a URL with secret')).toBe('[invalid URL redacted]');
    });
    it('redacts URLs embedded in request, console and exception messages', () => {
      const message = `Request failed: ${signedFixtureUrl('/model')} HTTP https://cdn.example/voice?auth=fixture`;
      expect(sanitizeNetworkText(message))
        .toBe('Request failed: https://cdn.example/model HTTP https://cdn.example/voice');
    });
    it('recursively sanitizes nested report data without changing measurement values', () => {
      expect(sanitizeEvidence({
        resourceTransfers: [{ url: 'https://cdn.example/model?signature=secret', encodedDataLength: 42 }],
        errors: [`Error: ${signedFixtureUrl('/voice')}`],
        passed: false,
      })).toEqual({
        resourceTransfers: [{ url: 'https://cdn.example/model', encodedDataLength: 42 }],
        errors: ['Error: https://cdn.example/voice'],
        passed: false,
      });
    });
  });
  it.each(REQUIRED_SUITES)('fails missing %s even when remaining suites pass', name => {
    const report = measuredReport();
    delete report.suites[name];
    expect(calculateGate(report).passed).toBe(false);
  });
  it.each(['failed', 'skipped'] as const)('fails %s suites', status => {
    const report = measuredReport();
    report.suites.tts!.status = status;
    expect(calculateGate(report).passed).toBe(false);
  });
  it.each([NaN, Infinity, -1, 0])('rejects invalid throughput %s', value => {
    const report = measuredReport();
    report.suites.llm!.value = value;
    expect(calculateGate(report).passed).toBe(false);
  });
  it('fails thresholds and execution violations independently', () => {
    const threshold = measuredReport();
    threshold.suites.fps!.passed = false;
    expect(calculateGate(threshold).passed).toBe(false);
    const execution = measuredReport();
    execution.errors.push('Injected renderer failure');
    expect(calculateGate(execution).passed).toBe(false);
  });
  it('fails empty samples, non-production builds and absent isolation', () => {
    for (const edit of [
      (report: BrowserReport) => { report.suites.memory!.samples = 0; },
      (report: BrowserReport) => { report.environment.productionBuild = false; },
      (report: BrowserReport) => { report.environment.crossOriginIsolated = false; },
    ]) {
      const report = measuredReport();
      edit(report);
      expect(calculateGate(report).passed).toBe(false);
    }
  });
  it('allows negative heap growth but not missing metrics', () => {
    const report = measuredReport();
    report.suites.memory!.value = -2;
    expect(calculateGate(report).passed).toBe(true);
    delete report.suites.memory!.value;
    expect(calculateGate(report).passed).toBe(false);
  });
  it('uses the slow FPS tail, not the fastest 95th percentile', () => {
    expect(percentile([5, ...Array<number>(19).fill(60)], 0.05)).toBe(5);
    expect(() => percentile([], 0.95)).toThrow();
    expect(() => percentile([0, 40], 0.95)).toThrow();
  });
  it('fails missing or excessive CPU long-task measurements', () => {
    const report = measuredReport();
    report.environment.requestedEngine = 'transformers';
    expect(calculateGate(report).passed).toBe(false);
    report.environment.longTaskApiAvailable = true;
    report.environment.inference = { maxLongTaskMs: 200 };
    expect(calculateGate(report).passed).toBe(true);
    report.environment.inference = { maxLongTaskMs: 201 };
    expect(calculateGate(report).passed).toBe(false);
    expect(isCpuResponsive(NaN)).toBe(false);
  });
  it('does not swallow legacy suite execution failures as passing results', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const report = await runAllBenchmarks({ include: ['fps'], output: 'json' });
      expect(report.passed).toBe(false);
      expect(report.violations).toEqual(expect.arrayContaining([
        expect.objectContaining({ test: 'FPS', metric: 'execution' }),
      ]));
    } finally { logs.mockRestore(); errors.mockRestore(); }
  });
  it('does not allow all suites to be excluded in the legacy runner', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect((await runAllBenchmarks({ include: [], output: 'json' })).passed).toBe(false);
    } finally { logs.mockRestore(); }
  });
});
