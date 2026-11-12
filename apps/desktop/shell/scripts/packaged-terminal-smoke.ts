// Packaged terminal smoke: the Herdr Core that ships inside the .app runs the
// terminals, and they behave the way the product promises.
//
// The proof runs the REAL bundled binary (Contents/Resources/app/herdr-core)
// through the same code the app uses to find, verify, start and talk to it:
//
//   provenance — the bundled binary matches the digest recorded when it was
//                staged from the pinned, checksum-verified release, and Core
//                reports the pinned version, protocol generation and methods;
//   run        — an Adea terminal is created through the terminal backend with
//                its durable scope labels, takes input, and shows its output;
//   persist    — the app's connection is dropped (the window closing), a fresh
//                host reconnects, finds the terminal again by its labels only
//                for its own scope, and the earlier output is still on screen;
//   recover    — the terminal's process is killed from outside: Core replaces
//                it with a fresh shell, and the backend reports a new
//                generation rather than pretending the old process survived;
//   timing     — startup, create, first paint and input-to-output latency are
//                recorded as evidence, not asserted against a guess.
//
// Core's own state lives in a private temporary tree; nothing here touches the
// developer's terminals. macOS and Linux only (the staged archive for the
// platform must be present).
//
// Usage: bun apps/desktop/shell/scripts/packaged-terminal-smoke.ts [--app-bundle <path>] [--artifact <path>]
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { Scope } from '../../../../packages/types/src/dev-runtime'
import { createTerminalBackend } from '../src/dev-runtime/terminal/core-terminals'
import { createAppCoreHost, type CoreHost } from '../src/herdr-core'
import { ADEA_CORE_SESSION } from '../src/herdr-core/transport'
// @ts-expect-error the staging script is plain ESM without declarations
import { socketSafeTempBase } from '../../scripts/herdr-core.mjs'
import { findAppBundle } from './packaged-install'

type Check = { check: string; ok: boolean; detail?: string }
const checks: Check[] = []
const timings: Record<string, number> = {}

function check(ok: boolean, description: string, detail?: string): boolean {
  checks.push({ check: description, ok, ...(detail !== undefined ? { detail } : {}) })
  if (ok) console.log(`  ok: ${description}${detail ? ` — ${detail}` : ''}`)
  else console.error(`  FAIL: ${description}${detail ? ` — ${detail}` : ''}`)
  return ok
}

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const OTHER_SCOPE: Scope = { ...SCOPE, workspaceId: '00000000-0000-4000-8000-000000000099' }
const decoder = new TextDecoder()

async function until<T>(read: () => T | undefined | false, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = read()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(10)
  }
}

async function timed<T>(name: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now()
  const result = await run()
  timings[name] = Math.round((performance.now() - started) * 100) / 100
  return result
}

async function main(): Promise<number> {
  if (process.platform === 'win32') {
    console.error('packaged-terminal-smoke: macOS and Linux only')
    return 2
  }
  const startedAt = new Date().toISOString()
  const artifactPath = argValue('--artifact') ?? 'artifacts/packaged/terminal-core.json'
  const appBundle =
    argValue('--app-bundle') ?? findAppBundle(join(import.meta.dir, '..', 'build')) ?? null
  if (!appBundle) {
    console.error(
      'packaged-terminal-smoke: no packaged app bundle found; run the packaged lane first'
    )
    return 2
  }
  // The app resolves Core relative to its own main-process directory.
  const entryDir = join(appBundle, 'Contents', 'Resources', 'app', 'bun')

  // Keep Core's socket paths short: macOS limits them to about 100 bytes.
  const root = mkdtempSync(join(socketSafeTempBase() as string, 'adea-pts-'))
  mkdirSync(join(root, 'run'), { mode: 0o700 })
  const worktree = join(root, 'worktree')
  mkdirSync(worktree)
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: root,
    XDG_STATE_HOME: join(root, 'state'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_RUNTIME_DIR: join(root, 'run'),
    TMPDIR: root,
    SHELL: '/bin/sh',
  }
  const hosts: CoreHost[] = []
  const open = (): CoreHost => {
    const host = createAppCoreHost({ entryDir, env })
    hosts.push(host)
    return host
  }

  let ok = true
  try {
    // provenance + startup
    const first = open()
    await timed('coreStartupMs', async () => {
      // A Core that cannot start (a socket path that is too long, say) loops "reconnecting"
      // instead of refusing; say what it reported rather than hang.
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          first.ready,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              const state = first.state()
              reject(
                new Error(
                  `Herdr Core did not become ready in 30 s (${state.status}${'message' in state ? `: ${state.message}` : ''})`
                )
              )
            }, 30_000)
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    })
    const hello = first.connection().hello
    ok =
      check(
        true,
        'the bundled Core starts and passes the app compatibility check',
        hello.version
      ) && ok

    // run
    const backend = createTerminalBackend({ core: first, scope: SCOPE })
    const terminalId = crypto.randomUUID()
    const created = await timed('createMs', () =>
      backend.create({
        terminalId,
        binding: {
          runtimeSessionId: '00000000-0000-4000-8000-0000000000c0',
          worktreeId: '00000000-0000-4000-8000-0000000000b0',
          processRecordId: crypto.randomUUID(),
        },
        cwd: worktree,
        argv: [],
        cols: 100,
        rows: 30,
        keep: true,
      })
    )
    ok = check(created.generation === 1, 'a new terminal starts at generation 1') && ok

    const chunks: string[] = []
    const attachStarted = performance.now()
    const viewer = await backend.attach(terminalId, {
      onData: (bytes) => {
        if (chunks.length === 0)
          timings.firstPaintMs = Math.round(performance.now() - attachStarted)
        chunks.push(decoder.decode(bytes))
      },
      onClose: () => undefined,
    })
    const typed = performance.now()
    await backend.write(terminalId, new TextEncoder().encode('echo packaged-$((6*7))\n'))
    await until(() => chunks.join('').includes('packaged-42') || undefined, 'the shell to answer')
    timings.inputToOutputMs = Math.round(performance.now() - typed)
    ok = check(true, 'input reaches the shell and its output is streamed back') && ok
    viewer.detach()

    // persist: the window closes, the app's connection goes away
    first.close()
    const second = open()
    await second.ready
    const again = createTerminalBackend({ core: second, scope: SCOPE })
    const adopted = again.get(terminalId)
    ok =
      check(
        adopted !== undefined && adopted.generation === 1 && adopted.core.state === 'live',
        'the terminal is still running after the app connection was dropped'
      ) && ok
    ok =
      check(
        createTerminalBackend({ core: second, scope: OTHER_SCOPE }).get(terminalId) === undefined,
        'another workspace on the same machine cannot see the terminal'
      ) && ok
    const repaint: string[] = []
    const reattached = await again.attach(terminalId, {
      onData: (bytes) => repaint.push(decoder.decode(bytes)),
      onClose: () => undefined,
    })
    await until(() => repaint.join('').includes('packaged-42') || undefined, 'the repaint')
    ok = check(true, 'reattaching repaints the earlier output from Core') && ok
    reattached.detach()

    // recover: the process dies; Core replaces it and the generation moves
    const pidBefore = again.get(terminalId)?.core.pid
    if (pidBefore == null) throw new Error('the terminal has no process to kill')
    process.kill(pidBefore, 'SIGKILL')
    await timed('recoverMs', async () => {
      await until(() => {
        const entry = again.get(terminalId)
        return (entry && entry.generation === 2 && entry.core.state === 'live') || undefined
      }, 'a fresh process and generation 2')
    })
    const replaced = again.get(terminalId)?.core.pid
    ok =
      check(
        replaced != null && replaced !== pidBefore,
        'a killed program is replaced by a fresh shell, never presented as the same process',
        `${pidBefore} → ${replaced}`
      ) && ok

    await again.kill(terminalId)
    ok = check(true, 'the terminal ends on request') && ok
  } catch (error) {
    ok = check(false, 'the packaged terminal proof completed', String(error)) && ok
  } finally {
    for (const host of hosts) host.close()
    Bun.spawnSync(
      [
        join(appBundle, 'Contents', 'Resources', 'app', 'herdr-core', 'herdr-core'),
        'server',
        'stop',
      ],
      {
        env: { ...env, HC_SESSION: ADEA_CORE_SESSION },
      }
    )
    rmSync(root, { recursive: true, force: true })
  }

  mkdirSync(dirname(artifactPath), { recursive: true })
  writeFileSync(
    artifactPath,
    JSON.stringify(
      {
        lane: 'packaged-terminal-core',
        appBundle,
        startedAt,
        finishedAt: new Date().toISOString(),
        bun: process.versions.bun,
        platform: `${process.platform}-${process.arch}`,
        command:
          'bun apps/desktop/shell/scripts/packaged-terminal-smoke.ts --app-bundle <Adea-dev.app>',
        timingsMs: timings,
        totals: { checks: checks.length, failed: checks.filter((entry) => !entry.ok).length },
        checks,
      },
      null,
      2
    ) + '\n',
    { mode: 0o600 }
  )
  console.log(`artifact: ${artifactPath}`)
  console.log(`timings (ms): ${JSON.stringify(timings)}`)
  if (ok) console.log('PACKAGED-TERMINAL-CORE PASS')
  else console.error('PACKAGED-TERMINAL-CORE FAILED')
  return ok ? 0 : 1
}

if (import.meta.main ?? process.argv[1] === new URL(import.meta.url).pathname) {
  main()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error('PACKAGED-TERMINAL-CORE ERROR', error)
      process.exit(1)
    })
}
