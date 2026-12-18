import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const args = process.argv.slice(2)
const allowedArgs = new Set(['--dry-run', '--verify'])

if (args.some((arg) => !allowedArgs.has(arg))) {
  console.error('Supported arguments: --dry-run, --verify')
  process.exit(2)
}

// These npm commands build for staging, so they must never write anywhere else. Production gets a
// release artifact through deploy_dist.py (docs/DEPLOY_CHECKLIST.md).
const remoteDir = process.env.DEPLOY_REMOTE_DIR?.trim() || process.env.JOKESTERS_SFTP_REMOTE_DIR?.trim()
if (remoteDir && !remoteDir.includes('staging')) {
  console.error(`Refusing to deploy: ${remoteDir} is not a staging folder.`)
  process.exit(2)
}

const env = {
  ...process.env,
  VITE_APP_BASE_PATH: process.env.VITE_APP_BASE_PATH || '/the-jokesters-staging/',
}
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

function run(command, commandArgs) {
  const result = spawnSync(command, commandArgs, { cwd: repoRoot, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run(npm, ['run', 'build'])
run(process.env.PYTHON || 'python3', ['scripts/deploy_dist.py', ...args])
