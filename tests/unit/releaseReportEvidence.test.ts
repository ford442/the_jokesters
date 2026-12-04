import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

describe('release report evidence', () => {
  it('does not turn a smoke pass into release or hardware approval', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jokesters-report-'))
    try {
      const report = path.join(dir, 'report.json')
      writeFileSync(report, JSON.stringify({
        ok: true, url: 'https://staging.test/the-jokesters/', versionSha: 'abc',
        flows: {}, startupTransfer: { bytes: 600, maxBytes: 1000, passed: true },
      }))
      const output = execFileSync(process.execPath, [
        path.resolve(import.meta.dirname, '../../scripts/release-report.mjs'),
        '--report', report, '--release', '4/5',
      ], { encoding: 'utf8' })
      expect(output).toContain('not a release approval')
      expect(output).toContain('600 bytes / 1000 byte budget — PASS')
      expect(output).toContain('NOT VERIFIED')
      expect(output).toContain('confirm against exact build commit')
      expect(output).not.toContain('software WebGL / no WebGPU adapter')
      expect(output).toContain('Do not close Refs #454')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
