// A real Herdr Core for tests: the pinned binary of this platform, staged once
// per machine, run in a private HOME/XDG tree so a test never touches the
// developer's own core. Tests that need a terminal run real processes in it;
// nothing here is a stand-in for Core.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// @ts-expect-error the staging script is plain ESM without declarations
import { coreTarget, socketSafeTempBase, stageHerdrCore } from '../../scripts/herdr-core.ts'
import { connectCore } from '../../shell/src/herdr-core/connection'
import { createCoreHost, type CoreHost } from '../../shell/src/herdr-core/host'
import type { CoreTerminal } from '../../shell/src/herdr-core/types'
import pin from '../../shell/src/herdr-core/pin.json' with { type: 'json' }
import { ADEA_CORE_SESSION, spawnCoreTransport } from '../../shell/src/herdr-core/transport'

export type TestCore = {
  host: CoreHost
  /** A second, independent host on the same core: what an app restart sees. */
  openAnotherHost(): CoreHost
  /** The private tree the core keeps its state in. */
  root: string
  /** Every byte the core persisted, for asserting that a secret never reached it. */
  persistedState(): string
  stop(): Promise<void>
}

let staged: Promise<string> | undefined

export function stagedCoreBinary(): Promise<string> {
  staged ??= stageHerdrCore({
    pin,
    target: coreTarget(),
    directory: join(tmpdir(), `adea-herdr-core-test-${pin.version}-${coreTarget()}`),
  }) as Promise<string>
  return staged
}

function walk(directory: string, visit: (file: string) => void): void {
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry)
    let stats
    try {
      stats = statSync(path)
    } catch {
      continue
    }
    if (stats.isDirectory()) walk(path, visit)
    else if (stats.isFile()) visit(path)
  }
}

/**
 * A "shell" that puts its terminal in raw mode and appends every byte it is
 * sent to a log file, so a test can assert exactly what reached a terminal's
 * process. Core runs it as the machine's shell for terminals with no program.
 */
export function writeStdinRecorder(directory: string): { shell: string; log: string } {
  const shell = join(directory, 'stdin-recorder.sh')
  const log = join(directory, 'stdin.log')
  writeFileSync(shell, `#!/bin/sh\nstty raw -echo\nexec cat > '${log}'\n`, { mode: 0o755 })
  chmodSync(shell, 0o755)
  return { shell, log }
}

export async function startTestCore(options: { shell?: string } = {}): Promise<TestCore> {
  const binary = await stagedCoreBinary()
  // Unix socket paths are short-limited: keep the tree directly under tmp.
  const root = mkdtempSync(join(socketSafeTempBase() as string, 'hc-'))
  mkdirSync(join(root, 'run'), { mode: 0o700 })
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: root,
    XDG_STATE_HOME: join(root, 'state'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_RUNTIME_DIR: join(root, 'run'),
    SHELL: options.shell ?? '/bin/sh',
  }
  const hosts: CoreHost[] = []
  const openHost = (): CoreHost => {
    const opened = createCoreHost({
      open: () =>
        connectCore({
          transport: spawnCoreTransport({ binary, env }),
          pinnedVersion: pin.version,
        }),
      cli: () => ({ binary, env }),
      backoffMs: () => 50,
    })
    hosts.push(opened)
    return opened
  }
  const host = openHost()
  await host.ready
  return {
    host,
    openAnotherHost: openHost,
    root,
    persistedState() {
      const chunks: string[] = []
      walk(root, (file) => {
        try {
          chunks.push(readFileSync(file).toString('latin1'))
        } catch {
          // A socket or a file that vanished is not state.
        }
      })
      return chunks.join('\n')
    },
    async stop() {
      for (const opened of hosts) opened.close()
      Bun.spawnSync([binary, 'server', 'stop'], { env: { ...env, HC_SESSION: ADEA_CORE_SESSION } })
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/**
 * Waits out Core's delay before it gives a lost kept terminal a fresh shell: loses a kept terminal
 * of its own and waits for its fresh shell. Any terminal lost before the call would have its fresh
 * shell by then too, however slow the machine is.
 */
export async function outlastShellRecovery(host: CoreHost): Promise<void> {
  const connection = host.connection()
  const { address } = await connection.request<CoreTerminal>('terminal.run', {
    argv: ['sleep', '600'],
    cwd: tmpdir(),
    keep: true,
  })
  const pidOtherThan = async (lost: number | undefined) => {
    const deadline = Date.now() + 20_000
    for (;;) {
      const pid = host.terminals().get(address)?.pid
      if (pid != null && pid !== lost) return pid
      if (Date.now() > deadline) throw new Error('timed out waiting for the control terminal')
      await Bun.sleep(10)
    }
  }
  const lost = await pidOtherThan(undefined)
  process.kill(lost, 'SIGKILL')
  await pidOtherThan(lost)
  await connection.request('terminal.kill', { terminal: address })
  await connection.request('terminal.rm', { terminal: address })
}

/**
 * Shell detection that names `shell` as the account's login shell, so a terminal created
 * without a profile runs the test's script the way Core ran its own $SHELL.
 */
export function testShellDetection(shell: string) {
  return {
    accountShell: () => shell,
    env: {},
    readEtcShells: () => undefined,
    isExecutable: (path: string) => path === shell,
    realpath: (path: string) => path,
  }
}
