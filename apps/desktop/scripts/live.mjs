// Live desktop: runs the shell from this checkout with the UI on a Vite dev
// server, so edits anywhere in the checkout show up in the open window.
//
// - UI edits (apps/web, packages/*) hot-reload through Vite, in place.
// - Shell edits (apps/desktop/shell/src) restart the shell process.
//
// With GitButler the checkout is every applied branch merged together,
// uncommitted edits included, so this window is the combined state of all of
// them. It keeps its own data folder and port, so it runs beside an installed Adea.
//
//   bun run desktop:live            # cloud: the local web dev server (localhost:3000)
//   bun run desktop:live --hosted   # cloud: the hosted origin (deliberate opt-in)
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, watch, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_CLOUD_ORIGIN,
  DESKTOP_TARGET_FILE,
  desktopBuildTarget,
  serializeDesktopTarget,
} from './cloud-config.mjs'
import {
  DEVELOPER_APP_NAME_VARIABLE,
  DEVELOPER_APP_VARIABLE,
  createShellRestarter,
  followWorkspace,
  DEVELOPER_APP_RESTART_EXIT_CODE,
  developerAppIdentity,
} from '@adea-ai/app-framework/developer-app'
import {
  createLiveWorkspaceLifecycle,
  createGroupDrainer,
  restartLiveShell,
} from './live-workspace.mjs'
import { runPreflight } from './live-preflight.mjs'
import { stageShellBuildInputs } from './stage-shell.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const desktopRoot = dirname(here)
const shellRoot = join(desktopRoot, 'shell')
const repositoryRoot = dirname(dirname(desktopRoot))
const webRoot = join(repositoryRoot, 'apps', 'web')

const hosted = process.argv.includes('--hosted')
const vitePort = Number(process.env.ADEA_LIVE_VITE_PORT ?? 5179)
const shellPort = Number(process.env.ADEA_LIVE_SHELL_PORT ?? 4799)
const dataDir =
  process.env.ADEA_LIVE_DATA_DIR ??
  join(process.env.HOME ?? '.', 'Library/Application Support/Adea Live')

const explicit = hosted
  ? (process.env.ADEA_CLOUD_ORIGIN ?? DEFAULT_CLOUD_ORIGIN)
  : process.env.ADEA_CLOUD_ORIGIN
const target = desktopBuildTarget({
  explicit,
  release: false,
  allowHosted: hosted ? 'true' : process.env.ADEA_ALLOW_HOSTED_CLOUD,
})

// The shell reads its build target from the client root; in live mode that
// root holds only the target record, and Vite serves everything else.
const liveRoot = join(webRoot, 'dist-desktop', 'live')
mkdirSync(liveRoot, { recursive: true })
writeFileSync(join(liveRoot, DESKTOP_TARGET_FILE), serializeDesktopTarget(target))
// The shell bundle copies the built client; an empty one is enough here.
mkdirSync(join(webRoot, 'dist-desktop', 'client'), { recursive: true })

// Current first: the checkout *is* the app, so the workspace has to be at the target
// branch, the previous instance's helpers gone, and dependencies installed before we
// build. Without the tracking step below, `but pull` cannot fetch and the app silently
// builds a stale workspace (see live-preflight.mjs).
runPreflight({
  run: (command, args, cwd) => {
    const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 300_000 })
    return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
  },
  checkout: repositoryRoot,
  dataDir,
  log: console.log,
})

if (!existsSync(join(shellRoot, 'node_modules', 'electrobun'))) {
  console.log('installing shell dependencies…')
  const install = spawnSync('bun', ['install'], { cwd: shellRoot, stdio: 'inherit' })
  if (install.status !== 0) process.exit(install.status ?? 1)
}
await stageShellBuildInputs()

// The live app's icon: the violet colourway at every iconset size (macOS sips).
const iconset = join(shellRoot, 'build', 'live-icon.iconset')
mkdirSync(iconset, { recursive: true })
const violet = join(shellRoot, 'resources', 'app-icons', 'violet.png')
for (const size of [16, 32, 128, 256, 512]) {
  for (const [scale, suffix] of [
    [1, ''],
    [2, '@2x'],
  ]) {
    const pixels = Math.min(size * scale, 512)
    const out = join(iconset, `icon_${size}x${size}${suffix}.png`)
    if (process.platform === 'darwin')
      spawnSync('sips', ['-z', String(pixels), String(pixels), violet, '--out', out], {
        stdio: 'ignore',
      })
  }
}

const groups = new Set()
const drainGroup = createGroupDrainer(groups)
// Each child leads its own process group, so stopping it also stops what it
// started (Electrobun's launcher and the app it runs).
function start(command, args, options) {
  const child = spawn(command, args, { stdio: 'inherit', detached: true, ...options })
  if (child.pid) groups.add(child)
  child.on('error', () => shutdown(1))
  child.on('exit', () => {
    if (!child.pid) return
    try {
      process.kill(-child.pid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') groups.delete(child)
    }
  })
  return child
}

const lifecycle = createLiveWorkspaceLifecycle({
  followWorkspace,
  restartExitCode: DEVELOPER_APP_RESTART_EXIT_CODE,
  checkout: repositoryRoot,
  run: (command, args, cwd) => {
    const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 300_000 })
    return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
  },
  stopChildren: async () => {
    shellWatcher?.close()
    await Promise.all([...groups].map((group) => drainGroup(group)))
  },
  install: () => spawnSync('bun', ['install'], { cwd: repositoryRoot, stdio: 'inherit' }).status,
  exit: (code) => process.exit(code),
  notify: (branches) => {
    if (process.platform !== 'darwin') return
    const message = JSON.stringify(
      `Unapplied ${branches.join(', ')}: conflicts with main. Rebase and apply again in GitButler.`
    )
    const child = spawn(
      'osascript',
      ['-e', `display notification ${message} with title "Adea (Dev)"`],
      { stdio: 'ignore' }
    )
    child.on('error', () => {})
    child.unref()
  },
})
let shellWatcher
const vite = start('bun', ['run', 'desktop:live'], {
  cwd: webRoot,
  env: {
    ...process.env,
    ADEA_DESKTOP_CLOUD_ORIGIN: target.cloudOrigin,
    // Dev SSR compiles the whole workspace graph from source; Node's default
    // ~4 GB heap runs out on the first page render.
    NODE_OPTIONS: [process.env.NODE_OPTIONS, '--max-old-space-size=12288']
      .filter(Boolean)
      .join(' '),
    ADEA_LIVE_VITE_PORT: String(vitePort),
  },
})
vite.on('exit', (code) => {
  console.error(`desktop live: the Vite dev server exited (${code ?? 'signal'})`)
  shutdown(code ?? 1)
})

const shellEnv = {
  ...process.env,
  // The framework's developer app: its build hook names the bundle "Adea (Dev).app".
  [DEVELOPER_APP_VARIABLE]: '1',
  [DEVELOPER_APP_NAME_VARIABLE]: developerAppIdentity({
    name: 'Adea',
    identifier: 'dev.adea.desktop',
  }).name,
  ADEA_CLIENT_ROOT: liveRoot,
  ADEA_CLIENT_DEV_URL: `http://127.0.0.1:${vitePort}`,
  ADEA_SHELL_PORT: String(shellPort),
  ADEA_DATA_DIR: dataDir,
  ...(hosted ? { ADEA_ALLOW_HOSTED_CLOUD: 'true', ADEA_CLOUD_ORIGIN: target.cloudOrigin } : {}),
}

let shell
let restarting = false
function startShell() {
  if (lifecycle.isStopping()) return
  shell = start('bunx', ['--bun', 'electrobun', 'dev'], { cwd: shellRoot, env: shellEnv })
  shell.on('exit', (code) => {
    if (restarting) return
    console.log(`desktop live: the shell exited (${code ?? 'signal'})`)
    shutdown(code ?? 0)
  })
}

// Shell (main process) edits cannot hot-reload; restart the shell on change.
shellWatcher = watch(
  join(shellRoot, 'src'),
  { recursive: true },
  createShellRestarter({
    currentShell: () => shell,
    log: console.log,
    // One restart at a time: resolves once the replacement shell has started.
    restart: (running) =>
      restartLiveShell(running, {
        drain: drainGroup,
        isStopping: lifecycle.isStopping,
        start: startShell,
        setRestarting: (value) => {
          restarting = value
        },
        fail: () => lifecycle.shutdown(1),
      }),
  })
)

function shutdown(code) {
  void lifecycle.shutdown(code)
}
process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

// The window opens on the shell at once, so wait until Vite answers first (its
// first start scans the whole UI and can take a minute).
async function waitForVite() {
  const url = `http://127.0.0.1:${vitePort}/@vite/client`
  for (;;) {
    if (lifecycle.isStopping()) return
    try {
      if ((await fetch(url)).ok) break
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  // Render the page once, so its first (slow) server compile happens before the window opens.
  await fetch(`http://127.0.0.1:${vitePort}/`, { signal: AbortSignal.timeout(120_000) }).catch(
    () => undefined
  )
}
console.log('desktop live: starting the Vite dev server…')
await waitForVite()

console.log(
  `desktop live: UI on http://127.0.0.1:${vitePort} (hot reload), shell on http://127.0.0.1:${shellPort}, cloud ${target.cloudOrigin}, data ${dataDir}`
)
startShell()

if (!lifecycle.isStopping()) lifecycle.start()
