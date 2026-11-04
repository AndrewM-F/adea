// Runs the real desktop shell for a flow test: the shell's own entry (Herdr Core, the Dev Runtime,
// the channel gateway, the loopback server that serves the built desktop client) with only the
// native window, the application menu and the macOS Keychain replaced
// (apps/desktop/tests/support/electrobun-headless.ts). Nothing here is a stand-in for the runtime.
//
// Prerequisites, once per machine (the spec says so when they are missing):
//   bun run --cwd apps/desktop shell:client:build         # apps/web/dist-desktop/client
//   the pinned Herdr Core staged at apps/desktop/shell/build/herdr-core
//   (bun -e "import('./apps/desktop/scripts/herdr-core.mjs')" via stageHerdrCore, as the desktop tests do)
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = process.cwd()
const clientIndex = resolve(root, 'apps/web/dist-desktop/client/index.html')
const coreBinary = resolve(root, 'apps/desktop/shell/build/herdr-core/herdr-core')

/** Why the real runtime cannot start here, or undefined when it can. */
export function headlessShellUnavailable(): string | undefined {
  if (process.platform === 'win32') return 'the headless shell is Linux and macOS only'
  if (!existsSync(clientIndex))
    return 'the desktop client is not built (bun run --cwd apps/desktop shell:client:build)'
  if (!existsSync(coreBinary))
    return 'Herdr Core is not staged at apps/desktop/shell/build/herdr-core'
  return undefined
}

export type HeadlessShell = {
  origin: string
  /** A git repository with one commit, outside the shell's data. */
  repository: string
  stop(): Promise<void>
}

async function until(probe: () => Promise<boolean>, what: string, ms: number): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await probe()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
  throw new Error(`timed out waiting for ${what}`)
}

function run(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd, stdio: 'ignore' })
    child.on('error', rejectRun)
    child.on('exit', (code) =>
      code === 0
        ? resolveRun()
        : rejectRun(new Error(`${command} ${args.join(' ')} exited ${code}`))
    )
  })
}

export async function startHeadlessShell(port: number): Promise<HeadlessShell> {
  // Short paths: Core's unix sockets have a small length limit.
  const base = mkdtempSync(join(tmpdir(), 'adea-hs-'))
  const dataDir = join(base, 'data')
  const home = join(base, 'home')
  const repository = join(base, 'repo')
  mkdirSync(dataDir)
  mkdirSync(home)
  mkdirSync(repository)
  await run('git', ['init', '-q', '-b', 'main'], repository)
  writeFileSync(join(repository, 'README.md'), '# Demo\n')
  await run('git', ['add', '.'], repository)
  await run(
    'git',
    ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', 'commit', '-q', '-m', 'init'],
    repository
  )

  const child: ChildProcess = spawn(
    'bun',
    ['--preload', '../tests/support/electrobun-headless.ts', 'src/bun/index.ts'],
    {
      cwd: resolve(root, 'apps/desktop/shell'),
      env: {
        ...process.env,
        ADEA_DATA_DIR: dataDir,
        ADEA_SHELL_PORT: String(port),
        HOME: home,
        SHELL: process.env.SHELL || '/bin/bash',
        // What the native folder panel answers: the folder that holds the repository.
        ADEA_HEADLESS_FOLDER_PICK: base,
      },
      stdio: 'ignore',
      detached: true,
    }
  )
  const origin = `http://127.0.0.1:${port}`
  const stop = async () => {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGTERM')
    } catch {
      /* already gone */
    }
    // Core outlives the shell by design; stop the one this run started, which lives under this HOME.
    spawnSync(coreBinary, ['server', 'stop'], {
      env: { ...process.env, HOME: home, HC_SESSION: 'adea' },
      stdio: 'ignore',
      timeout: 10_000,
    })
    rmSync(base, { recursive: true, force: true })
  }
  try {
    await until(
      async () => (await fetch(origin).catch(() => undefined))?.ok === true,
      'the shell to serve the client',
      60_000
    )
  } catch (error) {
    await stop()
    throw error
  }
  return { origin, repository, stop }
}
