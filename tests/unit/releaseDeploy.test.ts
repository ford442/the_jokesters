import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../../scripts/release/deploy.mjs', import.meta.url))

describe('npm deploy commands', () => {
  it.each(['DEPLOY_REMOTE_DIR', 'JOKESTERS_SFTP_REMOTE_DIR'])(
    'refuse a non-staging folder from %s before building',
    (variable) => {
      const result = spawnSync(process.execPath, [script, '--dry-run'], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, [variable]: '/var/www/the-jokesters' },
        timeout: 20_000,
      })

      expect(result.status).toBe(2)
      expect(result.stderr).toContain('not a staging folder')
    },
  )
})
