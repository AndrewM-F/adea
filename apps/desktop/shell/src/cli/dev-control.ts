// `adea dev`: control a running Adea (Dev) desktop instance from any terminal or agent.
import {
  callDevControl,
  DevControlClientError,
  resolveDevControlSocketPath,
  waitForDevControlReady,
} from '../dev-control'
import { runDevMcpServer } from './dev-mcp'

const DEV_CONTROL_USAGE = `adea dev: control a running Adea (Dev) instance without killing Herdr agents

Usage:
  adea dev status [--skip-fetch] [--json]
  adea dev pull [--no-restart] [--wait] [--json]
  adea dev restart [--shell | --vite | --full] [--wait] [--json]
  adea dev logs [--lines <n>] [--json]
  adea dev focus [--json]
  adea dev screenshot [--out <path>] [--base64] [--json]
  adea dev runtime <operation> [<json-payload>] [--json]
  adea dev ui state [--json]
  adea dev ui navigate <path> [--hard] [--json]
  adea dev ui reload [--json]
  adea dev ui console [--level all|error|warn] [--limit <n>] [--json]
  adea dev ui dom [<selector>] [--max <n>] [--json]
  adea dev ui click <selector> [--json]
  adea dev ui type <selector> <text> [--append] [--json]
  adea dev mcp

Options:
  --socket <path>   override control socket path (default: $ADEA_DEV_CONTROL_SOCKET)
  --json            print structured JSON output
`

export type DevCliIo = Readonly<{
  out: (line: string) => void
  err: (line: string) => void
  environment?: Readonly<Record<string, string | undefined>>
}>

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  if (index === -1) return undefined
  return args[index + 1]
}

function stripFlags(args: readonly string[], valueFlags: readonly string[]): string[] {
  const positional: string[] = []
  const takesValue = new Set(valueFlags)
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (takesValue.has(token)) {
      i += 1
      continue
    }
    if (token.startsWith('--')) continue
    positional.push(token)
  }
  return positional
}

export async function runDevControlCli(argv: readonly string[], io: DevCliIo): Promise<number> {
  const subcommand = argv[0]
  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    io.out(DEV_CONTROL_USAGE.trimEnd())
    return 0
  }

  const socketOverride = flagValue(argv, '--socket')
  const socketPath = socketOverride ?? resolveDevControlSocketPath(io.environment ?? process.env)
  const asJson = argv.includes('--json')
  const rest = argv.slice(1)

  if (subcommand === 'mcp') {
    return await runDevMcpServer(socketPath)
  }

  try {
    switch (subcommand) {
      case 'status': {
        const result = await callDevControl<Record<string, unknown>>(socketPath, 'dev.status', {
          skipFetch: rest.includes('--skip-fetch'),
        })
        if (asJson) {
          io.out(JSON.stringify(result, null, 2))
        } else {
          const checkout = (result.checkout ?? {}) as Record<string, unknown>
          const herdr = (result.herdr ?? {}) as Record<string, unknown>
          io.out(`Adea (Dev) ${String(result.appVersion ?? '')} (pid ${String(result.pid ?? '')})`)
          io.out(`  socket:   ${String(result.socketPath ?? socketPath)}`)
          io.out(
            `  checkout: ${String(checkout.checkout ?? '')} (${String(checkout.shortHead ?? 'unknown')}${checkout.dirty ? ', dirty' : ''})`
          )
          if (typeof checkout.behind === 'number') {
            io.out(`  behind:   ${checkout.behind} commit(s) behind origin/main`)
          }
          io.out(
            `  herdr:    ${String(herdr.status ?? 'unknown')} (${String(herdr.terminals ?? 0)} terminal(s))`
          )
          io.out(
            `  window:   ${result.windowFocused ? 'focused' : 'unfocused'} | runtime ${result.runtimeBound ? 'bound' : 'unbound'}`
          )
        }
        return 0
      }

      case 'pull': {
        const noRestart = rest.includes('--no-restart')
        const wait = rest.includes('--wait')
        const result = await callDevControl<Record<string, unknown>>(
          socketPath,
          'dev.pull',
          { noRestart },
          { timeoutMs: 180_000 }
        )
        let statusAfterRestart: Record<string, unknown> | undefined
        if (
          wait &&
          result.ok === true &&
          (result.scheduledRestart === 'shell' || result.scheduledRestart === 'full')
        ) {
          const previousPid = typeof result.pid === 'number' ? result.pid : undefined
          statusAfterRestart = await waitForDevControlReady(socketPath, { previousPid })
        }
        const combined = statusAfterRestart
          ? { ...result, ready: true, statusAfterRestart }
          : result
        if (asJson) {
          io.out(JSON.stringify(combined, null, 2))
        } else {
          io.out(String(result.message ?? (result.ok ? 'Pulled.' : 'Pull failed.')))
          if (result.rebuiltDeps) io.out('  rebuilt workspace client deps')
          if (result.scheduledRestart && result.scheduledRestart !== 'none') {
            io.out(`  refresh: ${String(result.scheduledRestart)} (Herdr terminals preserved)`)
          }
          if (statusAfterRestart) {
            io.out(`  ready:   pid ${String(statusAfterRestart.pid ?? '')}`)
          }
        }
        return result.ok === false ? 1 : 0
      }

      case 'restart': {
        const target = rest.includes('--full') ? 'full' : rest.includes('--vite') ? 'vite' : 'shell'
        const wait = rest.includes('--wait')
        const result = await callDevControl<Record<string, unknown>>(socketPath, 'dev.restart', {
          target,
        })
        let statusAfterRestart: Record<string, unknown> | undefined
        if (wait && target !== 'vite') {
          const previousPid = typeof result.pid === 'number' ? result.pid : undefined
          statusAfterRestart = await waitForDevControlReady(socketPath, { previousPid })
        }
        const combined = statusAfterRestart
          ? { ...result, ready: true, statusAfterRestart }
          : result
        if (asJson) {
          io.out(JSON.stringify(combined, null, 2))
        } else {
          io.out(`Restarting Adea (Dev) (${target}); Herdr terminals preserved.`)
          if (statusAfterRestart) {
            io.out(`Ready (pid ${String(statusAfterRestart.pid ?? '')}).`)
          }
        }
        return 0
      }

      case 'logs': {
        const linesRaw = flagValue(rest, '--lines')
        const lines = linesRaw ? Number.parseInt(linesRaw, 10) : 100
        const result = await callDevControl<{ path: string; exists: boolean; lines: string[] }>(
          socketPath,
          'dev.logs',
          { lines: Number.isFinite(lines) ? lines : 100 }
        )
        if (asJson) {
          io.out(JSON.stringify(result, null, 2))
        } else if (!result.exists) {
          io.out(`Log file not found: ${result.path}`)
        } else {
          for (const line of result.lines) io.out(line)
        }
        return 0
      }

      case 'focus': {
        const result = await callDevControl(socketPath, 'window.focus')
        io.out(asJson ? JSON.stringify(result, null, 2) : 'Focused Adea (Dev) window.')
        return 0
      }

      case 'screenshot': {
        const out = flagValue(rest, '--out')
        const base64 = rest.includes('--base64')
        const result = await callDevControl<{ path: string; bytes: number }>(
          socketPath,
          'window.screenshot',
          { ...(out ? { out } : {}), base64 }
        )
        if (asJson) {
          io.out(JSON.stringify(result, null, 2))
        } else {
          io.out(`${result.path} (${result.bytes} bytes)`)
        }
        return 0
      }

      case 'runtime': {
        const positional = stripFlags(rest, ['--socket'])
        const operation = positional[0]
        if (!operation) {
          io.err('Usage: adea dev runtime <operation> [<json-payload>] [--json]')
          return 1
        }
        let payload: Record<string, unknown> = {}
        if (positional[1]) {
          payload = JSON.parse(positional[1]) as Record<string, unknown>
        }
        const result = await callDevControl(socketPath, 'runtime.execute', { operation, payload })
        io.out(JSON.stringify(result, null, 2))
        return 0
      }

      case 'ui': {
        const action = rest[0]
        const uiRest = rest.slice(1)
        const positional = stripFlags(uiRest, ['--socket', '--level', '--limit', '--max'])
        let method = ''
        let params: Record<string, unknown> = {}
        switch (action) {
          case 'state':
            method = 'ui.state'
            break
          case 'navigate':
            if (!positional[0]) {
              io.err('Usage: adea dev ui navigate <path> [--hard]')
              return 1
            }
            method = 'ui.navigate'
            params = { to: positional[0], hard: uiRest.includes('--hard') }
            break
          case 'reload':
            method = 'ui.reload'
            break
          case 'console': {
            method = 'ui.console'
            const level = flagValue(uiRest, '--level')
            const limitRaw = flagValue(uiRest, '--limit')
            const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined
            params = {
              ...(level ? { level } : {}),
              ...(limit && Number.isFinite(limit) ? { limit } : {}),
            }
            break
          }
          case 'dom': {
            method = 'ui.dom'
            const maxRaw = flagValue(uiRest, '--max')
            const maxNodes = maxRaw ? Number.parseInt(maxRaw, 10) : undefined
            params = {
              ...(positional[0] ? { selector: positional[0] } : {}),
              ...(maxNodes && Number.isFinite(maxNodes) ? { maxNodes } : {}),
            }
            break
          }
          case 'click':
            if (!positional[0]) {
              io.err('Usage: adea dev ui click <selector>')
              return 1
            }
            method = 'ui.click'
            params = { selector: positional[0] }
            break
          case 'type':
            if (!positional[0] || positional[1] === undefined) {
              io.err('Usage: adea dev ui type <selector> <text> [--append]')
              return 1
            }
            method = 'ui.type'
            params = {
              selector: positional[0],
              text: positional[1],
              clear: !uiRest.includes('--append'),
            }
            break
          default:
            io.err(
              `Unknown ui action "${String(action ?? '')}". Use state, navigate, reload, console, dom, click, or type.`
            )
            return 1
        }
        const result = await callDevControl(socketPath, method, params)
        io.out(JSON.stringify(result, null, 2))
        return 0
      }

      default:
        io.err(`Unknown adea dev subcommand: ${subcommand}`)
        io.err('Run `adea dev --help` for usage.')
        return 1
    }
  } catch (error) {
    if (error instanceof DevControlClientError) {
      if (asJson) {
        io.out(JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }))
      } else {
        io.err(`adea dev: ${error.message}`)
      }
      return 1
    }
    const message = error instanceof Error ? error.message : String(error)
    if (asJson) {
      io.out(JSON.stringify({ ok: false, error: { code: 'error', message } }))
    } else {
      io.err(`adea dev: ${message}`)
    }
    return 1
  }
}
