// Composes the full Adea (Dev) control plane handler map:
// - Dev lifecycle & orientation: `dev.status`, `dev.context`, `dev.pull`, `dev.restart`, `dev.logs`
// - Window & shell: `window.focus`, `window.screenshot`, `shell.invoke`
// - Dev Runtime: `runtime.list`, `runtime.execute`
// - Herdr terminals: `terminal.list`, `terminal.read`, `terminal.send`
// - Renderer UI bridge: `ui.state`, `ui.snapshot`, `ui.navigate`, `ui.reload`, `ui.console`,
//   `ui.dom`, `ui.click`, `ui.type`, `ui.key`, `ui.wait`, `ui.eval`
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
  type Scope,
} from '../../../../../packages/types/src/dev-runtime'
import { defaultRun, type DevPullEnv, type DevPullRun } from '../dev-pull'
import {
  defaultDevLogPath,
  devCheckoutSummary,
  pullAndPrepareDevWorktree,
  readDevLogTail,
  type DevRestartKind,
} from './lifecycle'
import { DEV_PULL_LOCK_FILE, isRecord, type DevControlHandlers } from './protocol'
import { captureDevWindowScreenshot } from './screenshot'
import type { DevControlUiBridge } from './ui-bridge'

type DevControlRestartTarget = 'shell' | 'vite' | 'full'

type DevControlTerminalSummary = Readonly<{
  id: string
  name?: string
  address: string
  state: string
  cwd?: string
  pid?: number
  sessionId?: string
  worktreeId?: string
  agentStatus?: string
}>

type DevControlTerminalPort = Readonly<{
  list: () => readonly DevControlTerminalSummary[]
  read: (terminalAddressOrId: string, lines?: number) => Promise<string>
  /** Types text into a terminal as given; resolves with the bytes written. */
  send: (terminalAddressOrId: string, text: string) => Promise<number>
}>

export type DevControlDeps = Readonly<{
  appVersion: string
  pid: number
  dataDir: string
  socketPath: string
  shimPath?: string
  checkout: string
  viteUrl: string
  shellPort: number
  env?: DevPullEnv
  run?: DevPullRun
  logPath?: string
  isWindowFocused: () => boolean
  focusWindow: () => void
  herdrState: () => Readonly<{ status: string; terminals: number }>
  requestRestart: (target: DevControlRestartTarget) => void
  runtimeScope: () => Scope | undefined
  dispatchRuntime: (command: DevCommand) => Promise<unknown>
  invokeShell?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  terminals?: DevControlTerminalPort
  uiBridge: DevControlUiBridge
}>

const UI_METHODS = [
  'ui.state',
  'ui.snapshot',
  'ui.navigate',
  'ui.reload',
  'ui.console',
  'ui.dom',
  'ui.click',
  'ui.type',
  'ui.key',
  'ui.wait',
  'ui.eval',
] as const

function toRestartTarget(kind: DevRestartKind): DevControlRestartTarget | undefined {
  if (kind === 'shell') return 'shell'
  if (kind === 'full') return 'full'
  return undefined
}

function buildRuntimeCommand(
  scope: Scope,
  operation: DevOperation,
  body: Record<string, unknown>,
  resource?: DevCommand['resource']
): DevCommand {
  const definition = devOperationDefinitions[operation]
  const now = Date.now()
  return {
    schemaVersion: 1,
    operation,
    requestId: randomUUID(),
    nonce: randomBytes(16).toString('base64url'),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30_000).toISOString(),
    scope,
    capabilities: [...definition.capabilities],
    ...(definition.resource && resource ? { resource } : {}),
    body,
  }
}

function extractRuntimeItems(reply: unknown): readonly Record<string, unknown>[] {
  if (!isRecord(reply) || reply.ok !== true || !isRecord(reply.value)) return []
  return Array.isArray(reply.value.items) ? (reply.value.items as Record<string, unknown>[]) : []
}

export function createDevControlHandlers(deps: DevControlDeps): DevControlHandlers {
  const env = deps.env ?? process.env
  const run = deps.run ?? defaultRun
  const logPath = deps.logPath ?? defaultDevLogPath()

  const handlers: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> =
    {
      'dev.status': (params) => {
        const skipFetch = params.skipFetch === true
        const checkout = devCheckoutSummary({
          run,
          checkout: deps.checkout,
          env,
          skipFetch,
        })
        return {
          appVersion: deps.appVersion,
          pid: deps.pid,
          dataDir: deps.dataDir,
          socketPath: deps.socketPath,
          ...(deps.shimPath ? { cliPath: deps.shimPath } : {}),
          viteUrl: deps.viteUrl,
          shellPort: deps.shellPort,
          windowFocused: deps.isWindowFocused(),
          herdr: deps.herdrState(),
          runtimeBound: deps.runtimeScope() !== undefined,
          checkout,
        }
      },

      'dev.context': async (params) => {
        const skipFetch = params.skipFetch !== false
        const checkout = devCheckoutSummary({ run, checkout: deps.checkout, env, skipFetch })
        const scope = deps.runtimeScope()
        const [uiState, projectsReply, sessionsReply] = await Promise.all([
          deps.uiBridge.request('ui.state', {}, 3_000).catch(() => null),
          scope
            ? deps
                .dispatchRuntime(buildRuntimeCommand(scope, 'dev.project.list', {}))
                .catch(() => null)
            : Promise.resolve(null),
          scope
            ? deps
                .dispatchRuntime(buildRuntimeCommand(scope, 'dev.session.list', {}))
                .catch(() => null)
            : Promise.resolve(null),
        ])
        const projects = extractRuntimeItems(projectsReply).map((p) => ({
          id: p.id,
          name: p.name,
          rootPath: p.canonicalRoot ?? p.rootPath,
        }))
        const sessions = extractRuntimeItems(sessionsReply)
          .filter((s) => s.archived !== true)
          .map((s) => ({
            id: s.id,
            projectId: s.projectId,
            folderPath: s.folderPath,
            lifecycle: s.lifecycle,
            executionMode: s.executionMode,
          }))
        return {
          app: {
            version: deps.appVersion,
            pid: deps.pid,
            socketPath: deps.socketPath,
            ...(deps.shimPath ? { cliPath: deps.shimPath } : {}),
            windowFocused: deps.isWindowFocused(),
            herdr: deps.herdrState(),
          },
          checkout,
          ui: uiState,
          projects,
          activeSessions: sessions,
          terminals: deps.terminals ? deps.terminals.list() : [],
        }
      },

      'dev.pull': (params) => {
        const noRestart = params.noRestart === true
        const lockPath = join(deps.dataDir, DEV_PULL_LOCK_FILE)
        try {
          mkdirSync(deps.dataDir, { recursive: true })
          writeFileSync(lockPath, `${deps.pid}\n`, 'utf8')
        } catch {
          // Best-effort guard against live.ts shellWatcher racing git merge / bun install.
        }
        let result: ReturnType<typeof pullAndPrepareDevWorktree>
        try {
          result = pullAndPrepareDevWorktree({
            run,
            checkout: deps.checkout,
            env,
            noRestart,
          })
        } finally {
          try {
            rmSync(lockPath, { force: true })
          } catch {
            // Already removed.
          }
        }
        const scheduledRestart =
          !noRestart && result.ok ? toRestartTarget(result.restartKind) : undefined
        if (scheduledRestart) {
          // Delay slightly so the NDJSON reply flushes to the caller before the shell exits.
          setTimeout(() => deps.requestRestart(scheduledRestart), 120)
        } else if (!noRestart && result.ok && result.restartKind === 'reload') {
          setTimeout(() => {
            void deps.uiBridge.request('ui.reload', {}, 3_000).catch(() => undefined)
          }, 120)
        }
        return {
          ...result,
          pid: deps.pid,
          scheduledRestart:
            scheduledRestart ?? (result.restartKind === 'reload' && !noRestart ? 'reload' : 'none'),
        }
      },

      'dev.restart': (params) => {
        const rawTarget = typeof params.target === 'string' ? params.target.trim() : 'shell'
        if (rawTarget !== 'shell' && rawTarget !== 'vite' && rawTarget !== 'full') {
          throw new Error(`Invalid restart target "${rawTarget}". Use "shell", "vite", or "full".`)
        }
        setTimeout(() => deps.requestRestart(rawTarget), 120)
        return {
          restarting: true,
          target: rawTarget,
          pid: deps.pid,
          herdrPreserved: true,
        }
      },

      'dev.logs': (params) => {
        const lines = typeof params.lines === 'number' ? params.lines : 100
        const grep = typeof params.grep === 'string' ? params.grep : undefined
        const errorsOnly = params.errorsOnly === true
        const noNoise = params.noNoise === true
        return readDevLogTail(logPath, { lines, ...(grep ? { grep } : {}), errorsOnly, noNoise })
      },

      'window.focus': () => {
        deps.focusWindow()
        return { focused: true }
      },

      'window.screenshot': (params) => {
        const outputPath = typeof params.out === 'string' ? params.out : undefined
        const includeBase64 = params.base64 === true
        return captureDevWindowScreenshot({
          pid: deps.pid,
          ...(outputPath ? { outputPath } : {}),
          includeBase64,
        })
      },

      'shell.invoke': async (params) => {
        if (!deps.invokeShell) {
          throw new Error('shell.invoke is not available on this host.')
        }
        const cmd = typeof params.cmd === 'string' ? params.cmd.trim() : ''
        if (!cmd) throw new Error('shell.invoke requires a "cmd" string.')
        const args = isRecord(params.args) ? params.args : undefined
        return await deps.invokeShell(cmd, args)
      },

      'runtime.list': (params) => {
        const prefix = typeof params.prefix === 'string' ? params.prefix.trim() : ''
        const operations = (Object.keys(devOperationDefinitions) as DevOperation[])
          .filter((op) => !prefix || op.startsWith(prefix))
          .toSorted()
          .map((op) => {
            const def = devOperationDefinitions[op]
            return {
              operation: op,
              ...(def.resource ? { resource: def.resource } : {}),
              capabilities: [...def.capabilities],
            }
          })
        return { total: operations.length, operations }
      },

      'runtime.execute': async (params) => {
        const operationName = typeof params.operation === 'string' ? params.operation.trim() : ''
        if (!operationName || !(operationName in devOperationDefinitions)) {
          throw new Error(
            operationName
              ? `Unknown Dev Runtime operation "${operationName}".`
              : 'runtime.execute requires an "operation" string (e.g. "dev.project.list").'
          )
        }
        const operation = operationName as DevOperation
        const scope = deps.runtimeScope()
        if (!scope) {
          throw new Error(
            'Dev Runtime is not bound to an active workspace yet. Open a workspace in Adea (Dev) first.'
          )
        }
        const body = isRecord(params.payload)
          ? params.payload
          : isRecord(params.body)
            ? params.body
            : {}
        const resource = isRecord(params.resource)
          ? (params.resource as DevCommand['resource'])
          : undefined
        return await deps.dispatchRuntime(buildRuntimeCommand(scope, operation, body, resource))
      },

      'terminal.list': () => {
        if (!deps.terminals) return { terminals: [] }
        return { terminals: deps.terminals.list() }
      },

      'terminal.read': async (params) => {
        if (!deps.terminals) throw new Error('Herdr terminal port is unavailable.')
        const terminalId = typeof params.terminalId === 'string' ? params.terminalId.trim() : ''
        if (!terminalId) throw new Error('terminal.read requires a "terminalId" or Herdr address.')
        const lines =
          typeof params.lines === 'number' && Number.isFinite(params.lines)
            ? Math.max(1, Math.min(2000, Math.floor(params.lines)))
            : 120
        const text = await deps.terminals.read(terminalId, lines)
        return { terminalId, lines, text }
      },

      // `dev.terminal.input` only hands out a stream to write on, so the text goes through the
      // terminal port.
      'terminal.send': async (params) => {
        if (!deps.terminals) throw new Error('Herdr terminal port is unavailable.')
        const terminalId = typeof params.terminalId === 'string' ? params.terminalId.trim() : ''
        const text = typeof params.text === 'string' ? params.text : ''
        const enter = params.enter === true
        if (!terminalId) throw new Error('terminal.send requires a "terminalId".')
        const bytes = await deps.terminals.send(terminalId, enter ? `${text}\r` : text)
        return { terminalId, bytes }
      },
    }

  for (const method of UI_METHODS) {
    handlers[method] = (params) => deps.uiBridge.request(method, params)
  }

  return handlers
}

export * from './protocol'
export * from './server'
export * from './client'
export * from './lifecycle'
export * from './ui-bridge'
export * from './screenshot'
export * from './shim'
