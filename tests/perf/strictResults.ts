export const REQUIRED_SUITES = ['fps', 'memory', 'tts', 'llm'] as const;
export type SuiteName = typeof REQUIRED_SUITES[number];

export interface Measurement {
  status: 'measured' | 'failed' | 'skipped';
  passed: boolean;
  samples: number;
  value?: number;
  error?: string;
  workload: string;
}

export interface BrowserReport {
  environment: Record<string, unknown>;
  suites: Partial<Record<SuiteName, Measurement>>;
  errors: string[];
}

export function isCpuResponsive(maxLongTaskMs: unknown): boolean {
  return typeof maxLongTaskMs === 'number' && Number.isFinite(maxLongTaskMs) &&
    maxLongTaskMs >= 0 && maxLongTaskMs <= 200;
}

export function calculateGate(report: BrowserReport): { passed: boolean; violations: string[] } {
  const violations = [...report.errors];
  if (report.environment.productionBuild !== true || report.environment.crossOriginIsolated !== true) {
    violations.push('A cross-origin-isolated production browser build is required');
  }
  if (report.environment.requestedEngine === 'transformers') {
    const inference = report.environment.inference as { maxLongTaskMs?: unknown } | undefined;
    if (report.environment.longTaskApiAvailable !== true || !isCpuResponsive(inference?.maxLongTaskMs)) {
      violations.push('CPU responsiveness: missing Long Tasks evidence or a main-thread task exceeded 200 ms');
    }
  }
  for (const name of REQUIRED_SUITES) {
    const result = report.suites[name];
    if (!result || result.status !== 'measured' || result.passed !== true ||
        !Number.isInteger(result.samples) || result.samples < 1 ||
        typeof result.value !== 'number' || !Number.isFinite(result.value) ||
        (name !== 'memory' && result.value <= 0)) {
      const reason = result?.error ?? (result?.status === 'measured' && result.passed === false
        ? `threshold failed (measured ${result.value})`
        : 'missing, skipped, invalid, or failed measurement');
      violations.push(`${name}: ${reason}`);
    }
  }
  return { passed: violations.length === 0, violations };
}

export function percentile(samples: number[], fraction: number): number {
  if (samples.length === 0 || samples.some(value => !Number.isFinite(value) || value <= 0)) {
    throw new Error('Expected non-empty, positive, finite measurements');
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}
