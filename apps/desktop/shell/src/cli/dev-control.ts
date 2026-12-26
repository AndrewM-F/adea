// `adea dev` / `adea-dev`: control a running Adea (Dev) desktop instance from any terminal or agent.
import { closeSync, openSync, readSync, statSync, watch } from 'node:fs'

import type { ReadDevLogOptions } from '../dev-control'

const DEV_CONTROL_USAGE = `adea-dev: control a running Adea (Dev) instance without killing Herdr agents

Usage:
  adea-dev context [--json]
  adea-dev status [--skip-fetch] [--json]
  adea-dev pull [--no-restart] [--wait] [--no-focus] [--json]
  adea-dev restart [--shell | --vite | --full] [--wait] [--no-focus] [--json]
  adea-dev logs [--lines <n>] [--grep <str>] [--errors] [--no-noise] [--follow|-f] [--json]
  adea-dev focus [--json]
  adea-dev screenshot [--out <path>] [--base64] [--json]
  adea-dev shell <cmd> [<json-args>] [--json]
  adea-dev runtime list [<prefix>] [--json]
  adea-dev runtime <operation> [<json-payload>] [--resource <json>] [--json]
  adea-dev terminal list [--json]
  adea-dev terminal read <id> [--lines <n>] [--json]
  adea-dev terminal send <id> <text> [--enter] [--json]
  adea-dev ui state [--json]
  adea-dev ui snapshot [--filter <text>] [--max <n>] [--json]
  adea-dev ui navigate <path> [--hard] [--json]
  adea-dev ui reload [--json]
  adea-dev ui console [--level all|error|warn] [--limit <n>] [--json]
  adea-dev ui dom [<selector>] [--max <n>] [--json]
  adea-dev ui click [<selector>] [--ref <id>] [--text <str>] [--label <str>] [--role <str>]
  adea-dev ui type [<selector>] <text> [--ref <id>] [--label <str>] [--placeholder <str>] [--append] [--submit]
  adea-dev ui key <key> [--meta] [--ctrl] [--alt] [--shift]
  adea-dev ui wait [--selector <css>] [--text <str>] [--pathname <path>] [--timeout <ms>]
  adea-dev ui eval <expression>
  adea-dev mcp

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

function followDevLogFile(
  logPath: string,
  opts: ReadDevLogOptions,
  out: (line: string) => void,
  filterDevLogLines: typeof import('../dev-control').filterDevLogLines
): Promise<number> {
  let offset = 0
  try {
    offset = statSync(logPath).size
  } catch {
    offset = 0
  }
  let remainder = ''

  const drain = () => {
    let size = 0
    try {
      size = statSync(logPath).size
    } catch {
      return
    }
    if (size < offset) offset = 0
    if (size === offset) return
    const length = size - offset
    const buffer = Buffer.alloc(length)
    const fd = openSync(logPath, 'r')
    try {
      readSync(fd, buffer, 0, length, offset)
    } finally {
      closeSync(fd)
    }
    offset = size
    const chunk = remainder + buffer.toString('utf8')
    const parts = chunk.split('\n')
    remainder = parts.pop() ?? ''
    for (const line of filterDevLogLines(parts, opts)) {
      out(line)
    }
  }

  return new Promise<number>((resolve) => {
    const watcher = watch(logPath, () => drain())
    const poll = setInterval(drain, 500)
    const stop = () => {
      clearInterval(poll)
      watcher.close()
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      resolve(0)
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
}

export async function runDevControlCli(argv: readonly string[], io: DevCliIo): Promise<number> {
  const subcommand = argv[0]
  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    io.out(DEV_CONTROL_USAGE.trimEnd())
    return 0
  }

  const {
    callDevControl,
    DevControlClientError,
    filterDevLogLines,
    resolveDevControlSocketPath,
    waitForDevControlReady,
  } = await import('../dev-control')
  const socketOverride = flagValue(argv, '--socket')
  const socketPath = socketOverride ?? resolveDevControlSocketPath(io.environment ?? process.env)
  const asJson = argv.includes('--json')
  const rest = argv.slice(1)

  if (subcommand === 'mcp') {
    const { runDevMcpServer } = await import('./dev-mcp')
    return await runDevMcpServer(socketPath)
  }

  try {
    switch (subcommand) {
      case 'context': {
        const result = await callDevControl<Record<string, unknown>>(socketPath, 'dev.context', {
          skipFetch: !rest.includes('--fetch'),
        })
        io.out(JSON.stringify(result, null, 2))
        return 0
      }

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
          if (result.cliPath) io.out(`  cli:      ${String(result.cliPath)}`)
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
          if (!rest.includes('--no-focus')) {
            await callDevControl(socketPath, 'window.focus').catch(() => undefined)
          }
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
          if (!rest.includes('--no-focus')) {
            await callDevControl(socketPath, 'window.focus').catch(() => undefined)
          }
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
        const grep = flagValue(rest, '--grep')
        const follow = rest.includes('--follow') || rest.includes('-f')
        const logOpts: ReadDevLogOptions = {
          lines: Number.isFinite(lines) ? lines : 100,
          ...(grep ? { grep } : {}),
          errorsOnly: rest.includes('--errors'),
          noNoise: rest.includes('--no-noise'),
        }
        const result = await callDevControl<{ path: string; exists: boolean; lines: string[] }>(
          socketPath,
          'dev.logs',
          logOpts
        )
        if (asJson && !follow) {
          io.out(JSON.stringify(result, null, 2))
        } else if (!result.exists) {
          io.out(`Log file not found: ${result.path}`)
          return 0
        } else {
          for (const line of result.lines) io.out(line)
          if (follow) {
            return await followDevLogFile(result.path, logOpts, io.out, filterDevLogLines)
          }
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

      case 'shell': {
        const positional = stripFlags(rest, ['--socket'])
        const cmd = positional[0]
        if (!cmd) {
          io.err('Usage: adea-dev shell <cmd> [<json-args>] [--json]')
          return 1
        }
        const args = positional[1]
          ? (JSON.parse(positional[1]) as Record<string, unknown>)
          : undefined
        const result = await callDevControl(socketPath, 'shell.invoke', {
          cmd,
          ...(args ? { args } : {}),
        })
        io.out(JSON.stringify(result, null, 2))
        return 0
      }

      case 'runtime': {
        if (rest[0] === 'list') {
          const positional = stripFlags(rest.slice(1), ['--socket'])
          const prefix = positional[0]
          const result = await callDevControl(socketPath, 'runtime.list', prefix ? { prefix } : {})
          io.out(JSON.stringify(result, null, 2))
          return 0
        }
        const positional = stripFlags(rest, ['--socket', '--resource'])
        const operation = positional[0]
        if (!operation) {
          io.err(
            'Usage: adea-dev runtime <operation> [<json-payload>] [--resource <json>] [--json]'
          )
          return 1
        }
        const payload = positional[1] ? (JSON.parse(positional[1]) as Record<string, unknown>) : {}
        const resourceRaw = flagValue(rest, '--resource')
        const resource = resourceRaw
          ? (JSON.parse(resourceRaw) as Record<string, unknown>)
          : undefined
        const result = await callDevControl(socketPath, 'runtime.execute', {
          operation,
          payload,
          ...(resource ? { resource } : {}),
        })
        io.out(JSON.stringify(result, null, 2))
        return 0
      }

      case 'terminal': {
        const action = rest[0]
        const termRest = rest.slice(1)
        const positional = stripFlags(termRest, ['--socket', '--lines'])
        if (action === 'list') {
          const result = await callDevControl(socketPath, 'terminal.list')
          io.out(JSON.stringify(result, null, 2))
          return 0
        }
        if (action === 'read') {
          const terminalId = positional[0]
          if (!terminalId) {
            io.err('Usage: adea-dev terminal read <id> [--lines <n>] [--json]')
            return 1
          }
          const linesRaw = flagValue(termRest, '--lines')
          const lines = linesRaw ? Number.parseInt(linesRaw, 10) : 120
          const result = await callDevControl<{ text: string }>(socketPath, 'terminal.read', {
            terminalId,
            lines: Number.isFinite(lines) ? lines : 120,
          })
          io.out(asJson ? JSON.stringify(result, null, 2) : result.text)
          return 0
        }
        if (action === 'send') {
          const terminalId = positional[0]
          const text = positional[1]
          if (!terminalId || text === undefined) {
            io.err('Usage: adea-dev terminal send <id> <text> [--enter] [--json]')
            return 1
          }
          const result = await callDevControl(socketPath, 'terminal.send', {
            terminalId,
            text,
            enter: termRest.includes('--enter'),
          })
          io.out(JSON.stringify(result, null, 2))
          return 0
        }
        io.err('Usage: adea-dev terminal <list | read | send>')
        return 1
      }

      case 'ui': {
        const action = rest[0]
        const uiRest = rest.slice(1)
        const positional = stripFlags(uiRest, [
          '--socket',
          '--level',
          '--limit',
          '--max',
          '--filter',
          '--ref',
          '--text',
          '--label',
          '--placeholder',
          '--role',
          '--selector',
          '--pathname',
          '--timeout',
        ])
        let method = ''
        let params: Record<string, unknown> = {}
        switch (action) {
          case 'state':
            method = 'ui.state'
            break
          case 'snapshot': {
            method = 'ui.snapshot'
            const filter = flagValue(uiRest, '--filter')
            const maxRaw = flagValue(uiRest, '--max')
            const maxNodes = maxRaw ? Number.parseInt(maxRaw, 10) : undefined
            params = {
              ...(filter ? { filter } : {}),
              ...(maxNodes && Number.isFinite(maxNodes) ? { maxNodes } : {}),
            }
            break
          }
          case 'navigate':
            if (!positional[0]) {
              io.err('Usage: adea-dev ui navigate <path> [--hard]')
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
          case 'click': {
            const ref = flagValue(uiRest, '--ref')
            const text = flagValue(uiRest, '--text')
            const ariaLabel = flagValue(uiRest, '--label')
            const role = flagValue(uiRest, '--role')
            const selector = flagValue(uiRest, '--selector') ?? positional[0]
            if (!ref && !text && !ariaLabel && !role && !selector) {
              io.err(
                'Usage: adea-dev ui click [<selector>] [--ref <id>] [--text <str>] [--label <str>] [--role <str>]'
              )
              return 1
            }
            method = 'ui.click'
            params = {
              ...(ref ? { ref } : {}),
              ...(text ? { text } : {}),
              ...(ariaLabel ? { ariaLabel } : {}),
              ...(role ? { role } : {}),
              ...(selector ? { selector } : {}),
            }
            break
          }
          case 'type': {
            const ref = flagValue(uiRest, '--ref')
            const ariaLabel = flagValue(uiRest, '--label')
            const placeholder = flagValue(uiRest, '--placeholder')
            const explicitSelector = flagValue(uiRest, '--selector')
            const hasFlagTarget = Boolean(ref || ariaLabel || placeholder || explicitSelector)
            const selector = explicitSelector ?? (!hasFlagTarget ? positional[0] : undefined)
            const text = hasFlagTarget ? positional[0] : positional[1]
            if ((!hasFlagTarget && !selector) || text === undefined) {
              io.err(
                'Usage: adea-dev ui type [<selector>] <text> [--ref <id>] [--label <str>] [--placeholder <str>] [--append] [--submit]'
              )
              return 1
            }
            method = 'ui.type'
            params = {
              ...(ref ? { ref } : {}),
              ...(ariaLabel ? { ariaLabel } : {}),
              ...(placeholder ? { placeholder } : {}),
              ...(selector ? { selector } : {}),
              text,
              clear: !uiRest.includes('--append'),
              submit: uiRest.includes('--submit'),
            }
            break
          }
          case 'key': {
            const key = positional[0]
            if (!key) {
              io.err('Usage: adea-dev ui key <key> [--meta] [--ctrl] [--alt] [--shift]')
              return 1
            }
            method = 'ui.key'
            params = {
              key,
              meta: uiRest.includes('--meta'),
              ctrl: uiRest.includes('--ctrl'),
              alt: uiRest.includes('--alt'),
              shift: uiRest.includes('--shift'),
            }
            break
          }
          case 'wait': {
            const selector = flagValue(uiRest, '--selector')
            const text = flagValue(uiRest, '--text')
            const pathname = flagValue(uiRest, '--pathname')
            const timeoutRaw = flagValue(uiRest, '--timeout')
            const timeoutMs = timeoutRaw ? Number.parseInt(timeoutRaw, 10) : undefined
            if (!selector && !text && !pathname) {
              io.err(
                'Usage: adea-dev ui wait [--selector <css>] [--text <str>] [--pathname <path>] [--timeout <ms>]'
              )
              return 1
            }
            method = 'ui.wait'
            params = {
              ...(selector ? { selector } : {}),
              ...(text ? { text } : {}),
              ...(pathname ? { pathname } : {}),
              ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
            }
            break
          }
          case 'eval': {
            const expression = positional.join(' ')
            if (!expression) {
              io.err('Usage: adea-dev ui eval <expression>')
              return 1
            }
            method = 'ui.eval'
            params = { expression }
            break
          }
          default:
            io.err(
              `Unknown ui action "${String(action ?? '')}". Use state, snapshot, navigate, reload, console, dom, click, type, key, wait, or eval.`
            )
            return 1
        }
        const timeoutMs = method === 'ui.wait' ? 35_000 : 15_000
        const result = await callDevControl(socketPath, method, params, { timeoutMs })
        io.out(JSON.stringify(result, null, 2))
        return 0
      }

      default:
        io.err(`Unknown adea-dev subcommand: ${subcommand}`)
        io.err('Run `adea-dev --help` for usage.')
        return 1
    }
  } catch (error) {
    if (error instanceof DevControlClientError) {
      if (asJson) {
        io.out(JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }))
      } else {
        io.err(`adea-dev: ${error.message}`)
      }
      return 1
    }
    const message = error instanceof Error ? error.message : String(error)
    if (asJson) {
      io.out(JSON.stringify({ ok: false, error: { code: 'error', message } }))
    } else {
      io.err(`adea-dev: ${message}`)
    }
    return 1
  }
}
