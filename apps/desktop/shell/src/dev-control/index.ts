// Composes the full Adea (Dev) control plane handler map:
// - Dev lifecycle: `dev.status`, `dev.pull`, `dev.restart`, `dev.logs`
// - Window & runtime: `window.focus`, `window.screenshot`, `runtime.execute`
// - Renderer UI bridge: `ui.state`, `ui.navigate`, `ui.reload`, `ui.console`, `ui.dom`, `ui.click`, `ui.type`
import { randomBytes, randomUUID } from 'node:crypto'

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
import { isRecord, type DevControlHandlers } from './protocol'
import { captureDevWindowScreenshot } from './screenshot'
import type { DevControlUiBridge } from './ui-bridge'

type DevControlRestartTarget = 'shell' | 'vite' | 'full'

export type DevControlDeps = Readonly<{
  appVersion: string
  pid: number
  dataDir: string
  socketPath: string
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
  uiBridge: DevControlUiBridge
}>

const UI_METHODS = [
  'ui.state',
  'ui.navigate',
  'ui.reload',
  'ui.console',
  'ui.dom',
  'ui.click',
  'ui.type',
] as const

function toRestartTarget(kind: DevRestartKind): DevControlRestartTarget | undefined {
  if (kind === 'shell') return 'shell'
  if (kind === 'full') return 'full'
  return undefined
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
          viteUrl: deps.viteUrl,
          shellPort: deps.shellPort,
          windowFocused: deps.isWindowFocused(),
          herdr: deps.herdrState(),
          runtimeBound: deps.runtimeScope() !== undefined,
          checkout,
        }
      },

      'dev.pull': (params) => {
        const noRestart = params.noRestart === true
        const result = pullAndPrepareDevWorktree({
          run,
          checkout: deps.checkout,
          env,
        })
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
        return readDevLogTail(logPath, lines)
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
        const definition = devOperationDefinitions[operation]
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
        const now = Date.now()
        const command: DevCommand = {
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
        return await deps.dispatchRuntime(command)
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
