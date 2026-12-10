// Adea (Dev) renderer bridge for the local agent control plane (`ui.*` commands).
//
// Mounted only in dev desktop runs (`import.meta.env.DEV && isDesktopRuntime()`).
// Listens for `adea:dev-control-request` events from the shell over the authenticated
// channel and replies via `desktop_dev_control_reply`.
import { invoke, isDesktopRuntime, listen } from './desktop-bridge'

const DEV_CONTROL_UI_REQUEST_EVENT = 'adea:dev-control-request'
const MAX_CONSOLE_ENTRIES = 100
const MAX_TEXT_LENGTH = 200
const DEFAULT_MAX_DOM_NODES = 60

type ConsoleEntry = Readonly<{
  at: string
  level: 'error' | 'warn'
  message: string
}>

type ControlRequestPayload = Readonly<{
  requestId: string
  method: string
  params?: Record<string, unknown>
}>

let started = false
const consoleBuffer: ConsoleEntry[] = []

function recordConsole(level: 'error' | 'warn', parts: readonly unknown[]): void {
  const message = parts
    .map((part) => {
      if (part instanceof Error) return part.stack ?? part.message
      if (typeof part === 'string') return part
      try {
        return JSON.stringify(part)
      } catch {
        return String(part)
      }
    })
    .join(' ')
    .slice(0, 1000)

  consoleBuffer.push({ at: new Date().toISOString(), level, message })
  if (consoleBuffer.length > MAX_CONSOLE_ENTRIES) {
    consoleBuffer.splice(0, consoleBuffer.length - MAX_CONSOLE_ENTRIES)
  }
}

function installConsoleCapture(target: Window): void {
  const origError = globalThis.console.error.bind(globalThis.console)
  const origWarn = globalThis.console.warn.bind(globalThis.console)
  globalThis.console.error = (...args: unknown[]) => {
    recordConsole('error', args)
    origError(...args)
  }
  globalThis.console.warn = (...args: unknown[]) => {
    recordConsole('warn', args)
    origWarn(...args)
  }
  target.addEventListener('error', (event) => {
    recordConsole('error', [event.message || 'Uncaught window error'])
  })
  target.addEventListener('unhandledrejection', (event) => {
    recordConsole('error', ['Unhandled rejection:', event.reason])
  })
}

function summarizeElement(el: Element): Record<string, unknown> {
  const rect = el.getBoundingClientRect()
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_LENGTH)
  const role = el.getAttribute('role')
  const ariaLabel = el.getAttribute('aria-label')
  const testId = el.getAttribute('data-testid')
  return {
    tag: el.tagName.toLowerCase(),
    ...(el.id ? { id: el.id } : {}),
    ...(role ? { role } : {}),
    ...(ariaLabel ? { ariaLabel } : {}),
    ...(testId ? { testId } : {}),
    ...(text ? { text } : {}),
    rect: {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
  }
}

function dispatchUiCommand(
  target: Window,
  method: string,
  params: Record<string, unknown>
): unknown {
  const doc = target.document
  switch (method) {
    case 'ui.state': {
      const active = doc.activeElement
      return {
        href: target.location.href,
        pathname: target.location.pathname,
        search: target.location.search,
        hash: target.location.hash,
        title: doc.title,
        visibilityState: doc.visibilityState,
        viewport: { width: target.innerWidth, height: target.innerHeight },
        focusedElement: active && active !== doc.body ? summarizeElement(active) : null,
        consoleErrorCount: consoleBuffer.filter((e) => e.level === 'error').length,
      }
    }

    case 'ui.navigate': {
      const to = typeof params.to === 'string' ? params.to.trim() : ''
      if (!to.startsWith('/')) {
        throw new Error('ui.navigate requires a relative path starting with "/".')
      }
      if (params.hard === true) {
        setTimeout(() => target.location.assign(to), 40)
        return { navigated: true, to, hard: true }
      }
      target.history.pushState({}, '', to)
      target.dispatchEvent(new PopStateEvent('popstate'))
      return { navigated: true, to, pathname: target.location.pathname }
    }

    case 'ui.reload': {
      setTimeout(() => target.location.reload(), 50)
      return { reloading: true }
    }

    case 'ui.console': {
      const level = typeof params.level === 'string' ? params.level : 'all'
      const limit =
        typeof params.limit === 'number' && Number.isFinite(params.limit)
          ? Math.max(1, Math.min(MAX_CONSOLE_ENTRIES, Math.floor(params.limit)))
          : 50
      const filtered =
        level === 'error' || level === 'warn'
          ? consoleBuffer.filter((entry) => entry.level === level)
          : consoleBuffer
      return { entries: filtered.slice(-limit), totalBuffered: consoleBuffer.length }
    }

    case 'ui.dom': {
      const selector =
        typeof params.selector === 'string' && params.selector.trim() !== ''
          ? params.selector.trim()
          : 'h1, h2, h3, [role="alert"], [role="dialog"], [data-testid], button, a[href], input, textarea'
      const maxNodes =
        typeof params.maxNodes === 'number' && Number.isFinite(params.maxNodes)
          ? Math.max(1, Math.min(200, Math.floor(params.maxNodes)))
          : DEFAULT_MAX_DOM_NODES
      const matches = Array.from(doc.querySelectorAll(selector))
      return {
        selector,
        totalMatches: matches.length,
        nodes: matches.slice(0, maxNodes).map(summarizeElement),
      }
    }

    case 'ui.click': {
      const selector = typeof params.selector === 'string' ? params.selector.trim() : ''
      if (!selector) throw new Error('ui.click requires a CSS "selector".')
      const el = doc.querySelector(selector)
      if (!el || !(el instanceof HTMLElement)) {
        throw new Error(`No clickable element matched selector: ${selector}`)
      }
      el.click()
      return { clicked: true, element: summarizeElement(el) }
    }

    case 'ui.type': {
      const selector = typeof params.selector === 'string' ? params.selector.trim() : ''
      const text = typeof params.text === 'string' ? params.text : ''
      if (!selector) throw new Error('ui.type requires a CSS "selector".')
      const el = doc.querySelector(selector)
      if (!el || !(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
        throw new Error(`No input/textarea element matched selector: ${selector}`)
      }
      el.focus()
      const nextValue = params.clear === false ? `${el.value}${text}` : text
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      if (setter) setter.call(el, nextValue)
      else el.value = nextValue
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return { typed: true, valueLength: nextValue.length }
    }

    default:
      throw new Error(`Unsupported UI control method: ${method}`)
  }
}

/**
 * Starts the Adea (Dev) renderer control bridge. No-op outside dev desktop runs.
 */
export function startDevControlBridge(target: Window = window): void {
  if (started || !import.meta.env.DEV || !isDesktopRuntime()) return
  started = true
  installConsoleCapture(target)

  void listen<ControlRequestPayload>(DEV_CONTROL_UI_REQUEST_EVENT, ({ payload }) => {
    if (!payload || typeof payload.requestId !== 'string' || typeof payload.method !== 'string') {
      return
    }
    try {
      const result = dispatchUiCommand(target, payload.method, payload.params ?? {})
      void invoke('desktop_dev_control_reply', {
        requestId: payload.requestId,
        ok: true,
        result,
      }).catch(() => undefined)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      void invoke('desktop_dev_control_reply', {
        requestId: payload.requestId,
        ok: false,
        error: message,
      }).catch(() => undefined)
    }
  }).catch(() => undefined)
}
