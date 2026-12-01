import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const tauriBin = require.resolve('@tauri-apps/cli/tauri.js')

const args = new Set(process.argv.slice(2))
const isDev = args.has('--dev')
const portableOnly = args.has('--portable-only')
const installerOnly = args.has('--installer-only')

const env = { ...process.env }
const cargoBin = path.join(os.homedir(), '.cargo', 'bin')
if (existsSync(cargoBin)) {
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
  const currentPath = env[pathKey] ?? ''
  if (!currentPath.toLowerCase().includes(cargoBin.toLowerCase())) {
    env[pathKey] = currentPath ? `${cargoBin}${path.delimiter}${currentPath}` : cargoBin
  }
}

const runTauri = (tauriArgs) => {
  const result = spawnSync(process.execPath, [tauriBin, ...tauriArgs], {
    cwd: root,
    stdio: 'inherit',
    env,
  })
  if (result.error) {
    throw result.error
  }
  if ((result.status ?? 1) !== 0) {
    process.exit(result.status ?? 1)
  }
}

if (isDev) {
  runTauri(['dev'])
  process.exit(0)
}

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = pkg.version
const productName = 'Knode'

if (portableOnly) {
  runTauri(['build', '--no-bundle'])
} else {
  runTauri(['build', '--bundles', 'nsis'])
}

const releaseDir = path.join(root, 'release')
mkdirSync(releaseDir, { recursive: true })

const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
const outputs = []

if (!installerOnly) {
  const portableSrc = path.join(root, 'src-tauri', 'target', 'release', `${productName}.exe`)
  if (!existsSync(portableSrc)) {
    throw new Error(`Expected desktop binary not found: ${portableSrc}`)
  }
  const portableDest = path.join(releaseDir, `${productName}_${version}_${arch}-portable.exe`)
  copyFileSync(portableSrc, portableDest)
  outputs.push({ label: 'Portable EXE', file: portableDest })
}

if (!portableOnly) {
  const nsisDir = path.join(root, 'src-tauri', 'target', 'release', 'bundle', 'nsis')
  const installerName = `${productName}_${version}_${arch}-setup.exe`
  const installerSrc = path.join(nsisDir, installerName)
  if (!existsSync(installerSrc)) {
    throw new Error(`Expected NSIS installer not found: ${installerSrc}`)
  }
  const installerDest = path.join(releaseDir, installerName)
  copyFileSync(installerSrc, installerDest)
  outputs.push({ label: 'Installer EXE', file: installerDest })
}

const licenseSrc = path.join(root, 'LICENSE')
if (existsSync(licenseSrc)) {
  copyFileSync(licenseSrc, path.join(releaseDir, 'LICENSE'))
}

const formatSize = (bytes) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`

process.stdout.write('\nDesktop build artifacts ready:\n')
for (const item of outputs) {
  const size = formatSize(statSync(item.file).size)
  process.stdout.write(`  - ${item.label}: ${path.relative(root, item.file)} (${size})\n`)
}
