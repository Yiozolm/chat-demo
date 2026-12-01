import { rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const rspackPkg = require.resolve('@rspack/cli/package.json')
const rspackBin = path.join(path.dirname(rspackPkg), 'bin', 'rspack.js')

rmSync(path.join(root, 'dist'), { recursive: true, force: true })

const result = spawnSync(process.execPath, [rspackBin, 'build', '-c', 'rspack.config.ts'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, NODE_ENV: 'production' },
})

if (result.error) {
  throw result.error
}
process.exit(result.status ?? 1)
