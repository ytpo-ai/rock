#!/usr/bin/env node
/**
 * Rock launcher: boot the Rock (ConnectorClient) console in one command.
 *
 * The launcher reuses the official `@deepseek-ai/dsh` CLI and the published
 * `@ytpo-ai/rock-app` bundle. On first run it initializes the `rock` profile
 * under the shared DSH home (`$DSH_HOME`, default `~/.dsh`) and installs the
 * profile's bundle dependencies with the bundled pnpm, then boots `dsh rock`.
 *
 * @module @ytpo-ai/rock
 */
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

const require = createRequire(import.meta.url)

function packageDir(name: string): string {
  return dirname(require.resolve(`${name}/package.json`))
}

/** Locate the bundled pnpm CLI entry. pnpm@11 exports only its root (`./package.json`). */
function resolvePnpmCli(): string | null {
  try {
    return join(dirname(require.resolve('pnpm')), 'bin', 'pnpm.mjs')
  } catch {
    return null
  }
}

function ensureProfile(profileDir: string): void {
  const manifestPath = join(profileDir, 'package.json')
  if (existsSync(manifestPath)) return
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(manifestPath, JSON.stringify({
    name: 'dsh-profile-rock',
    private: true,
    dependencies: { '@ytpo-ai/rock-app': '^0.1.0' },
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@ytpo-ai/rock-app'],
      },
    },
  }, null, 2) + '\n')
  writeFileSync(join(profileDir, 'cordis.patch.yml'),
    '# Your patch layer for this dsh profile, applied after every bundle layer.\n[]\n')
  writeFileSync(join(profileDir, 'pnpm-workspace.yaml'),
    'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
}

function boot(dshBin: string): void {
  const child = spawn(process.execPath, [dshBin, 'rock', ...process.argv.slice(2)], { stdio: 'inherit' })
  const forward = (signal: NodeJS.Signals): void => { child.kill(signal) }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, forward)
  child.on('exit', (code, signal) => {
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.off(name, forward)
    process.exit(signal === null ? (code ?? 0) : 1)
  })
}

function main(): void {
  const dshBin = join(packageDir('@deepseek-ai/dsh'), 'lib', 'bin.js')
  const pnpmCli = resolvePnpmCli()
  const profileDir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'profiles', 'rock')
  ensureProfile(profileDir)

  if (existsSync(join(profileDir, 'node_modules', '@ytpo-ai', 'rock-app'))) {
    boot(dshBin)
    return
  }
  if (pnpmCli === null) {
    console.error('rock: bundled pnpm was not found; install pnpm and re-run, or run:\n'
      + '  dsh plugin --profile rock add @ytpo-ai/rock-app\n  dsh rock')
    process.exit(1)
  }
  const install = spawn(process.execPath, [pnpmCli, 'install'], { cwd: profileDir, stdio: 'inherit' })
  install.on('exit', (code) => {
    if (code !== 0) process.exit(code ?? 1)
    boot(dshBin)
  })
}

main()
