// Adea (Dev) renderer bridge for the local agent control plane (`ui.*` commands).
//
// Mounted only in dev desktop runs (`import.meta.env.DEV && isDesktopRuntime()`).
// Listens for `adea:dev-control-request` events from the shell over the authenticated
// channel and replies via `desktop_dev_control_reply`.
import { invoke, isDesktopRuntime, listen } from './desktop-bridge'

const DEV_CONTROL_UI_REQUEST_EVENT = 'adea:dev-control-request'
const MAX_CONSOLE_ENTRIES = 100
const MAX_TEXT_LENGTH = 160
const DEFAULT_MAX_DOM_NODES = 60
const DEFAULT_MAX_SNAPSHOT_NODES = 120

const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'input',
  'textarea',
  'select',
  '[role="button"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="dialog"]',
  '[role="alert"]',
  '[contenteditable="true"]',
  'h1',
  'h2',
  'h3',
].join(', ')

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
const refRegistry = new Map<string, WeakRef<Element>>()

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

function isElementVisible(target: Window, el: Element): boolean {
  if (el.getAttribute('aria-hidden') === 'true') return false
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  if (rect.bottom < 0 || rect.right < 0) return false
  if (rect.top > target.innerHeight || rect.left > target.innerWidth) return false
  const style = target.getComputedStyle(el)
  return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0
}

function elementLabel(el: Element): string {
  const aria = el.getAttribute('aria-label')?.trim()
  if (aria) return aria.slice(0, MAX_TEXT_LENGTH)
  const placeholder = el.getAttribute('placeholder')?.trim()
  if (placeholder) return placeholder.slice(0, MAX_TEXT_LENGTH)
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
  return text.slice(0, MAX_TEXT_LENGTH)
}

function summarizeElement(el: Element, ref?: string): Record<string, unknown> {
  const rect = el.getBoundingClientRect()
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_LENGTH)
  const role = el.getAttribute('role')
  const ariaLabel = el.getAttribute('aria-label')
  const testId = el.getAttribute('data-testid')
  const disabled = el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'
  const selected =
    el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current') === 'page'
  const value =
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement
      ? el.value.slice(0, MAX_TEXT_LENGTH)
      : undefined
  return {
    ...(ref ? { ref } : {}),
    tag: el.tagName.toLowerCase(),
    ...(el.id ? { id: el.id } : {}),
    ...(role ? { role } : {}),
    ...(ariaLabel ? { ariaLabel } : {}),
    ...(testId ? { testId } : {}),
    ...(text && text !== ariaLabel ? { text } : {}),
    ...(value ? { value } : {}),
    ...(disabled ? { disabled: true } : {}),
    ...(selected ? { selected: true } : {}),
    rect: {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
  }
}

function resolveTargetElement(target: Window, params: Record<string, unknown>): Element {
  const doc = target.document
  const ref = typeof params.ref === 'string' ? params.ref.trim() : ''
  if (ref) {
    const el = refRegistry.get(ref)?.deref()
    if (!el || !el.isConnected) {
      throw new Error(`Ref "${ref}" is stale or no longer mounted. Run ui.snapshot again.`)
    }
    return el
  }

  const selector = typeof params.selector === 'string' ? params.selector.trim() : ''
  if (selector) {
    const el = doc.querySelector(selector)
    if (!el) throw new Error(`No element matched selector: ${selector}`)
    return el
  }

  const ariaLabel = typeof params.ariaLabel === 'string' ? params.ariaLabel.trim() : ''
  const text = typeof params.text === 'string' ? params.text.trim() : ''
  const placeholder = typeof params.placeholder === 'string' ? params.placeholder.trim() : ''
  const role = typeof params.role === 'string' ? params.role.trim() : ''

  if (ariaLabel || text || placeholder || role) {
    const candidates = Array.from(doc.querySelectorAll(INTERACTIVE_SELECTOR)).filter((el) =>
      isElementVisible(target, el)
    )
    const lowerAria = ariaLabel.toLowerCase()
    const lowerText = text.toLowerCase()
    const lowerPlaceholder = placeholder.toLowerCase()

    const match = candidates.find((el) => {
      if (role && el.getAttribute('role') !== role && el.tagName.toLowerCase() !== role) {
        return false
      }
      if (lowerAria) {
        const val = (el.getAttribute('aria-label') ?? '').toLowerCase()
        if (!val.includes(lowerAria)) return false
      }
      if (lowerPlaceholder) {
        const val = (el.getAttribute('placeholder') ?? '').toLowerCase()
        if (!val.includes(lowerPlaceholder)) return false
      }
      if (lowerText) {
        const val = elementLabel(el).toLowerCase()
        if (!val.includes(lowerText)) return false
      }
      return true
    })
    if (match) return match
    throw new Error(
      `No visible interactive element matched ${JSON.stringify({ ariaLabel, text, placeholder, role })}.`
    )
  }

  throw new Error('Specify one of: ref, selector, text, ariaLabel, placeholder, or role.')
}

async function waitForCondition(
  target: Window,
  params: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const timeoutMs =
    typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs)
      ? Math.max(100, Math.min(30_000, Math.floor(params.timeoutMs)))
      : 8_000
  const selector = typeof params.selector === 'string' ? params.selector.trim() : ''
  const text = typeof params.text === 'string' ? params.text.trim() : ''
  const pathname = typeof params.pathname === 'string' ? params.pathname.trim() : ''
  if (!selector && !text && !pathname) {
    throw new Error('ui.wait requires at least one of: selector, text, or pathname.')
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    const pathnameOk = !pathname || target.location.pathname === pathname
    const selectorOk = !selector || target.document.querySelector(selector) !== null
    const textOk =
      !text || (target.document.body?.innerText ?? '').toLowerCase().includes(text.toLowerCase())
    if (pathnameOk && selectorOk && textOk) {
      return {
        matched: true,
        pathname: target.location.pathname,
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${JSON.stringify({ selector, text, pathname })}.`
  )
}

async function dispatchUiCommand(
  target: Window,
  method: string,
  params: Record<string, unknown>
): Promise<unknown> {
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

    case 'ui.snapshot': {
      const maxNodes =
        typeof params.maxNodes === 'number' && Number.isFinite(params.maxNodes)
          ? Math.max(1, Math.min(300, Math.floor(params.maxNodes)))
          : DEFAULT_MAX_SNAPSHOT_NODES
      const filterText = typeof params.filter === 'string' ? params.filter.trim().toLowerCase() : ''
      refRegistry.clear()
      const visible = Array.from(doc.querySelectorAll(INTERACTIVE_SELECTOR)).filter((el) => {
        if (!isElementVisible(target, el)) return false
        if (!filterText) return true
        return elementLabel(el).toLowerCase().includes(filterText)
      })
      const nodes = visible.slice(0, maxNodes).map((el, index) => {
        const ref = `e${index + 1}`
        refRegistry.set(ref, new WeakRef(el))
        return summarizeElement(el, ref)
      })
      return {
        pathname: target.location.pathname,
        search: target.location.search,
        title: doc.title,
        totalVisible: visible.length,
        nodes,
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
          : INTERACTIVE_SELECTOR
      const maxNodes =
        typeof params.maxNodes === 'number' && Number.isFinite(params.maxNodes)
          ? Math.max(1, Math.min(200, Math.floor(params.maxNodes)))
          : DEFAULT_MAX_DOM_NODES
      const matches = Array.from(doc.querySelectorAll(selector))
      return {
        selector,
        totalMatches: matches.length,
        nodes: matches.slice(0, maxNodes).map((el) => summarizeElement(el)),
      }
    }

    case 'ui.click': {
      const el = resolveTargetElement(target, params)
      if (!(el instanceof HTMLElement)) {
        throw new Error(`Matched element <${el.tagName.toLowerCase()}> is not clickable.`)
      }
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      el.click()
      return { clicked: true, element: summarizeElement(el) }
    }

    case 'ui.type': {
      const text = typeof params.text === 'string' ? params.text : ''
      const el = resolveTargetElement(target, params)
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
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
        if (params.submit === true) {
          el.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
          )
        }
        return { typed: true, valueLength: nextValue.length }
      }
      if (el instanceof HTMLElement && el.isContentEditable) {
        el.focus()
        el.textContent = params.clear === false ? `${el.textContent ?? ''}${text}` : text
        el.dispatchEvent(new Event('input', { bubbles: true }))
        return { typed: true, valueLength: (el.textContent ?? '').length }
      }
      throw new Error(`Matched element <${el.tagName.toLowerCase()}> is not editable.`)
    }

    case 'ui.key': {
      const key = typeof params.key === 'string' ? params.key : ''
      if (!key) throw new Error('ui.key requires a "key" string (e.g. "k", "Escape", "Enter").')
      const active = doc.activeElement instanceof HTMLElement ? doc.activeElement : doc.body
      const init: KeyboardEventInit = {
        key,
        metaKey: params.meta === true,
        ctrlKey: params.ctrl === true,
        altKey: params.alt === true,
        shiftKey: params.shift === true,
        bubbles: true,
        cancelable: true,
      }
      active.dispatchEvent(new KeyboardEvent('keydown', init))
      active.dispatchEvent(new KeyboardEvent('keyup', init))
      return { dispatched: true, key, target: active.tagName.toLowerCase() }
    }

    case 'ui.wait':
      return await waitForCondition(target, params)

    case 'ui.eval': {
      const expression = typeof params.expression === 'string' ? params.expression : ''
      if (!expression.trim()) throw new Error('ui.eval requires a non-empty "expression" string.')
      // Dev-only renderer evaluation for live inspection/debugging.
      const fn = new Function('window', 'document', `return (${expression})`)
      const raw = await Promise.resolve(fn(target, doc))
      return { value: raw === undefined ? null : JSON.parse(JSON.stringify(raw)) }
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
    void dispatchUiCommand(target, payload.method, payload.params ?? {})
      .then((result) =>
        invoke('desktop_dev_control_reply', {
          requestId: payload.requestId,
          ok: true,
          result,
        }).catch(() => undefined)
      )
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        return invoke('desktop_dev_control_reply', {
          requestId: payload.requestId,
          ok: false,
          error: message,
        }).catch(() => undefined)
      })
  }).catch(() => undefined)
}
