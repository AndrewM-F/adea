// Adea's own scripts that Bun runs in a folder Adea does not control read none of its config.
import { afterAll, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { stdioServer } from '../shell/src/app-packages/host'
import { confineReadyInfo } from '../shell/src/app-packages/sidecar-sandbox'
import { buildDevShimScript } from '../shell/src/dev-control/shim'

const root = mkdtempSync(join(tmpdir(), 'adea-isolated-bun-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const project = join(root, 'project')
mkdirSync(project)
writeFileSync(join(project, 'bunfig.toml'), 'preload = ["./preload.ts"]\n')
writeFileSync(join(project, 'preload.ts'), "console.log('preloaded')\n")
writeFileSync(join(project, '.env'), 'FROM_PROJECT=1\n')
const SCRIPT = "console.log('ran', process.env.FROM_PROJECT ?? 'none')\n"

function runInProject(argv: string[]): string {
  const env = { PATH: process.env.PATH ?? '' }
  return Bun.spawnSync(argv, { cwd: project, env }).stdout.toString().trim()
}

test("a sandboxed app's MCP relay reads no config from the harness's project", () => {
  const relay = join(root, 'launch-relay.js')
  const bunConfig = join(root, 'bunfig.toml')
  writeFileSync(relay, SCRIPT)
  writeFileSync(bunConfig, '')
  const runDir = join(root, 'run')
  const socket = join(runDir, 'launch.sock')
  const info = confineReadyInfo(
    { stdio: { command: 'app', args: [], env: { ADEA_APP_LAUNCH_SOCKET: socket } } } as never,
    { runDir, execPath: process.execPath, relay, bunConfig }
  ) as { stdio?: { command: string; args: string[] } }
  expect(info.stdio?.command).toBe(process.execPath)
  expect(runInProject([info.stdio!.command, ...info.stdio!.args])).toBe('ran none')
})

test("an app's own relay on Adea's Bun reads no config from the harness's project", () => {
  const relay = join(root, 'app-relay.js')
  writeFileSync(relay, SCRIPT)
  const args = ['--no-install', relay, 'launch']
  const own = stdioServer({ stdio: { command: process.execPath, args } }, process.execPath)!
  expect(runInProject([own.command, ...own.args])).toBe('ran none')
  // An argument of the app's own server is not Bun's.
  const server = { command: process.execPath, args: [...args, '--config=server.json'] }
  const started = stdioServer({ stdio: server }, process.execPath)!
  expect(runInProject([started.command, ...started.args])).toBe('ran none')
  // Another program, and an app that names its own config, start as the app asked.
  expect(stdioServer({ stdio: { command: 'server', args } }, process.execPath)!.args).toEqual(args)
  const named = ['--config=/app/bunfig.toml', relay]
  expect(
    stdioServer({ stdio: { command: process.execPath, args: named } }, process.execPath)!.args
  ).toEqual(named)
  // `bun x` refuses the flags, so a server started through it keeps its own arguments.
  const packaged = stdioServer(
    { stdio: { command: process.execPath, args: ['x', '--version'] } },
    process.execPath
  )!
  expect(runInProject([packaged.command, ...packaged.args])).toBe(Bun.version)
})

test.skipIf(process.platform === 'win32')(
  'the adea-dev shim reads no config from the folder it is run in',
  () => {
    const checkout = join(root, 'checkout')
    const cli = join(checkout, 'apps', 'desktop', 'shell', 'src', 'cli')
    mkdirSync(cli, { recursive: true })
    writeFileSync(join(cli, 'dev-control-bin.ts'), SCRIPT)
    const shim = join(root, 'adea-dev')
    writeFileSync(
      shim,
      buildDevShimScript({ bunPath: process.execPath, checkout, socketPath: '/run/adea.sock' })
    )
    chmodSync(shim, 0o755)
    expect(runInProject([shim])).toBe('ran none')
  }
)
