// Zero-dependency stdio MCP (Model Context Protocol) server wrapping the Adea (Dev) control socket.
//
// Exposes typed tools for any MCP-native agent (Claude Code, Codex, Antigravity, Cursor, etc.)
// over the exact same owner-only Unix domain socket used by `adea dev`.
import { createInterface } from 'node:readline'

import { callDevControl, resolveDevControlSocketPath, waitForDevControlReady } from '../dev-control'

type JsonRpcRequest = {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

type McpToolDef = Readonly<{
  name: string
  description: string
  inputSchema: Record<string, unknown>
}>

const DEV_MCP_TOOLS: readonly McpToolDef[] = [
  {
    name: 'adea_dev_status',
    description:
      'Inspect the running Adea (Dev) instance: git HEAD, commits behind origin/main, dirty status, Herdr terminal count, shell/Vite health, and window focus.',
    inputSchema: {
      type: 'object',
      properties: {
        skipFetch: {
          type: 'boolean',
          description: 'Skip git fetch origin main for a faster local-only status check.',
        },
      },
    },
  },
  {
    name: 'adea_dev_pull',
    description:
      'Fast-forward the managed Adea (Dev) worktree to origin/main, rebuild workspace deps if needed, and perform the lightest safe refresh (Vite reload, shell restart, or full runner restart) without killing Herdr agent processes.',
    inputSchema: {
      type: 'object',
      properties: {
        noRestart: {
          type: 'boolean',
          description: 'Pull and rebuild without restarting the app.',
        },
        wait: {
          type: 'boolean',
          description: 'Wait until the restarted shell comes back online before returning.',
        },
      },
    },
  },
  {
    name: 'adea_dev_restart',
    description:
      'Restart Adea (Dev) (shell, vite, or full runner) without killing any running Herdr terminals or agents.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['shell', 'vite', 'full'],
          description: 'What to restart (default: shell).',
        },
        wait: {
          type: 'boolean',
          description: 'Wait until the restarted shell comes back online before returning.',
        },
      },
    },
  },
  {
    name: 'adea_dev_logs',
    description: 'Read the tail of the Adea (Dev) launcher/shell log file.',
    inputSchema: {
      type: 'object',
      properties: {
        lines: {
          type: 'number',
          description: 'Number of trailing lines to return (default: 100).',
        },
      },
    },
  },
  {
    name: 'adea_dev_focus',
    description: 'Bring the Adea (Dev) window to the foreground.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'adea_dev_screenshot',
    description:
      'Capture a PNG screenshot of the Adea (Dev) window (macOS) to inspect visual changes.',
    inputSchema: {
      type: 'object',
      properties: {
        out: { type: 'string', description: 'Optional output file path for the PNG.' },
      },
    },
  },
  {
    name: 'adea_dev_runtime',
    description:
      'Execute a Dev Runtime operation (e.g. dev.project.list, dev.worktree.list, dev.terminal.list, dev.git.status) against the active workspace in Adea (Dev).',
    inputSchema: {
      type: 'object',
      required: ['operation'],
      properties: {
        operation: { type: 'string', description: 'Dev Runtime operation name.' },
        payload: { type: 'object', description: 'JSON payload for the operation.' },
      },
    },
  },
  {
    name: 'adea_dev_ui_state',
    description:
      'Read current renderer state: route pathname, title, viewport, focused element, and error count.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'adea_dev_ui_navigate',
    description: 'Navigate the Adea (Dev) UI to a relative path (e.g. "/").',
    inputSchema: {
      type: 'object',
      required: ['to'],
      properties: {
        to: { type: 'string', description: 'Relative path starting with "/".' },
        hard: {
          type: 'boolean',
          description: 'Perform a full page navigation instead of SPA pushState.',
        },
      },
    },
  },
  {
    name: 'adea_dev_ui_reload',
    description: 'Reload the Adea (Dev) webview.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'adea_dev_ui_console',
    description: 'Read buffered renderer console errors and warnings captured since boot.',
    inputSchema: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['all', 'error', 'warn'] },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'adea_dev_ui_dom',
    description:
      'Inspect rendered DOM elements (summary of landmarks/controls, or a specific CSS selector).',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string' },
        maxNodes: { type: 'number' },
      },
    },
  },
  {
    name: 'adea_dev_ui_click',
    description: 'Click a visible element in the Adea (Dev) UI by CSS selector.',
    inputSchema: {
      type: 'object',
      required: ['selector'],
      properties: {
        selector: { type: 'string' },
      },
    },
  },
  {
    name: 'adea_dev_ui_type',
    description: 'Type text into an input or textarea in the Adea (Dev) UI by CSS selector.',
    inputSchema: {
      type: 'object',
      required: ['selector', 'text'],
      properties: {
        selector: { type: 'string' },
        text: { type: 'string' },
        clear: { type: 'boolean' },
      },
    },
  },
]

const TOOL_TO_METHOD: Readonly<Record<string, string>> = {
  adea_dev_status: 'dev.status',
  adea_dev_pull: 'dev.pull',
  adea_dev_restart: 'dev.restart',
  adea_dev_logs: 'dev.logs',
  adea_dev_focus: 'window.focus',
  adea_dev_screenshot: 'window.screenshot',
  adea_dev_runtime: 'runtime.execute',
  adea_dev_ui_state: 'ui.state',
  adea_dev_ui_navigate: 'ui.navigate',
  adea_dev_ui_reload: 'ui.reload',
  adea_dev_ui_console: 'ui.console',
  adea_dev_ui_dom: 'ui.dom',
  adea_dev_ui_click: 'ui.click',
  adea_dev_ui_type: 'ui.type',
}

export async function dispatchDevMcpTool(
  socketPath: string,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const method = TOOL_TO_METHOD[name]
  if (!method) throw new Error(`Unknown MCP tool: ${name}`)

  const timeoutMs = method === 'dev.pull' ? 180_000 : 15_000
  const result = await callDevControl<Record<string, unknown>>(socketPath, method, args, {
    timeoutMs,
  })

  const shouldWait =
    args.wait === true &&
    ((method === 'dev.restart' && args.target !== 'vite') ||
      (method === 'dev.pull' &&
        (result.scheduledRestart === 'shell' || result.scheduledRestart === 'full')))
  if (shouldWait) {
    const previousPid = typeof result.pid === 'number' ? result.pid : undefined
    const readyStatus = await waitForDevControlReady(socketPath, { previousPid })
    return { ...result, ready: true, statusAfterRestart: readyStatus }
  }
  return result
}

function writeJsonRpc(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

/**
 * Runs the stdio MCP server until stdin closes.
 */
export async function runDevMcpServer(socketPath?: string): Promise<number> {
  const resolvedSocket = socketPath ?? resolveDevControlSocketPath()
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

  for await (const rawLine of rl) {
    const line = rawLine.trim()
    if (!line) continue
    let req: JsonRpcRequest
    try {
      req = JSON.parse(line) as JsonRpcRequest
    } catch {
      writeJsonRpc({ id: null, error: { code: -32700, message: 'Parse error' } })
      continue
    }

    const id = req.id ?? null
    if (req.method === 'notifications/initialized' || req.id === undefined) {
      continue
    }

    if (req.method === 'initialize') {
      writeJsonRpc({
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'adea-dev-control', version: '1.0.0' },
        },
      })
      continue
    }

    if (req.method === 'tools/list') {
      writeJsonRpc({ id, result: { tools: DEV_MCP_TOOLS } })
      continue
    }

    if (req.method === 'tools/call') {
      const toolName = typeof req.params?.name === 'string' ? req.params.name : ''
      const toolArgs =
        typeof req.params?.arguments === 'object' &&
        req.params.arguments !== null &&
        !Array.isArray(req.params.arguments)
          ? (req.params.arguments as Record<string, unknown>)
          : {}
      try {
        const result = await dispatchDevMcpTool(resolvedSocket, toolName, toolArgs)
        writeJsonRpc({
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        writeJsonRpc({
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: message }],
          },
        })
      }
      continue
    }

    writeJsonRpc({
      id,
      error: { code: -32601, message: `Method not found: ${String(req.method ?? '')}` },
    })
  }
  return 0
}
