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
const WHITESPACE_RUN = /\s+/g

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

type BridgeLifecycle = {
  stopped: boolean
  cleanupConsole?: () => void
  unsubscribe?: () => void
}

let started = false
let activeLifecycle: BridgeLifecycle | undefined
const consoleBuffer: Array<ConsoleEntry | undefined> = Array.from({
  length: MAX_CONSOLE_ENTRIES,
})
let consoleStart = 0
let consoleSize = 0
let consoleErrorCount = 0
const refRegistry = new Map<string, WeakRef<Element>>()
const ignoreReplyError = () => undefined

function messagePart(part: unknown): string | undefined {
  if (part instanceof Error) return part.stack ?? part.message
  if (typeof part === 'string') return part
  try {
    return JSON.stringify(part)
  } catch {
    return String(part)
  }
}

function recordConsole(level: 'error' | 'warn', parts: readonly unknown[]): void {
  let message = ''
  const count = parts.length
  for (let index = 0; index < count; index += 1) {
    if (index > 0) message += ' '
    const text = messagePart(parts[index])
    if (text !== undefined) message += text
  }
  message = message.slice(0, 1000)

  const entry: ConsoleEntry = { at: new Date().toISOString(), level, message }
  if (consoleSize < MAX_CONSOLE_ENTRIES) {
    consoleBuffer[(consoleStart + consoleSize) % MAX_CONSOLE_ENTRIES] = entry
    consoleSize += 1
  } else {
    const evicted = consoleBuffer[consoleStart]
    if (evicted?.level === 'error') consoleErrorCount -= 1
    consoleBuffer[consoleStart] = entry
    consoleStart = (consoleStart + 1) % MAX_CONSOLE_ENTRIES
  }
  if (level === 'error') consoleErrorCount += 1
}

function consoleEntries(level: string, limit: number): ConsoleEntry[] {
  const onlyLevel = level === 'error' || level === 'warn' ? level : undefined
  const entries: ConsoleEntry[] = []
  for (let offset = consoleSize - 1; offset >= 0 && entries.length < limit; offset -= 1) {
    const entry = consoleBuffer[(consoleStart + offset) % MAX_CONSOLE_ENTRIES]
    if (!entry) continue
    if (onlyLevel && entry.level !== onlyLevel) continue
    entries.push(entry)
  }
  entries.reverse()
  return entries
}

function resetBridgeState(): void {
  consoleBuffer.fill(undefined)
  consoleStart = 0
  consoleSize = 0
  consoleErrorCount = 0
  refRegistry.clear()
}

function onWindowError(event: ErrorEvent): void {
  recordConsole('error', [event.message || 'Uncaught window error'])
}

function onUnhandledRejection(event: PromiseRejectionEvent): void {
  recordConsole('error', ['Unhandled rejection:', event.reason])
}

function installConsoleCapture(target: Window, lifecycle: BridgeLifecycle): () => void {
  const originalError = globalThis.console.error
  const originalWarn = globalThis.console.warn
  const origError = originalError.bind(globalThis.console)
  const origWarn = originalWarn.bind(globalThis.console)
  const consoleError = (...args: unknown[]) => {
    if (!lifecycle.stopped) recordConsole('error', args)
    origError(...args)
  }
  const consoleWarn = (...args: unknown[]) => {
    if (!lifecycle.stopped) recordConsole('warn', args)
    origWarn(...args)
  }
  globalThis.console.error = consoleError
  globalThis.console.warn = consoleWarn

  target.addEventListener('error', onWindowError)
  target.addEventListener('unhandledrejection', onUnhandledRejection)

  return () => {
    if (globalThis.console.error === consoleError) globalThis.console.error = originalError
    if (globalThis.console.warn === consoleWarn) globalThis.console.warn = originalWarn
    target.removeEventListener('error', onWindowError)
    target.removeEventListener('unhandledrejection', onUnhandledRejection)
  }
}

function visibleRect(target: Window, el: Element): DOMRect | null {
  if (el.getAttribute('aria-hidden') === 'true') return null
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  if (rect.bottom < 0 || rect.right < 0) return null
  if (rect.top > target.innerHeight || rect.left > target.innerWidth) return null
  const style = target.getComputedStyle(el)
  if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) {
    return null
  }
  return rect
}

function elementText(el: Element): string {
  const raw = el.textContent
  if (!raw) return ''
  return raw.replace(WHITESPACE_RUN, ' ').trim().slice(0, MAX_TEXT_LENGTH)
}

function elementLabel(el: Element): string {
  const aria = el.getAttribute('aria-label')?.trim()
  if (aria) return aria.slice(0, MAX_TEXT_LENGTH)
  const placeholder = el.getAttribute('placeholder')?.trim()
  if (placeholder) return placeholder.slice(0, MAX_TEXT_LENGTH)
  return elementText(el)
}

function summarizeElement(
  el: Element,
  ref?: string,
  measuredRect?: DOMRect
): Record<string, unknown> {
  const rect = measuredRect ?? el.getBoundingClientRect()
  const text = elementText(el)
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
  const summary: Record<string, unknown> = {}
  if (ref) summary.ref = ref
  summary.tag = el.tagName.toLowerCase()
  const id = el.id
  if (id) summary.id = id
  if (role) summary.role = role
  if (ariaLabel) summary.ariaLabel = ariaLabel
  if (testId) summary.testId = testId
  if (text && text !== ariaLabel) summary.text = text
  if (value) summary.value = value
  if (disabled) summary.disabled = true
  if (selected) summary.selected = true
  summary.rect = {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  }
  return summary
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
    const lowerAria = ariaLabel.toLowerCase()
    const lowerText = text.toLowerCase()
    const lowerPlaceholder = placeholder.toLowerCase()
    const matches = doc.querySelectorAll(INTERACTIVE_SELECTOR)
    const count = matches.length
    for (let index = 0; index < count; index += 1) {
      const el = matches[index]
      if (role && el.getAttribute('role') !== role && el.tagName.toLowerCase() !== role) {
        continue
      }
      if (lowerAria) {
        const val = (el.getAttribute('aria-label') ?? '').toLowerCase()
        if (!val.includes(lowerAria)) continue
      }
      if (lowerPlaceholder) {
        const val = (el.getAttribute('placeholder') ?? '').toLowerCase()
        if (!val.includes(lowerPlaceholder)) continue
      }
      if (lowerText) {
        const val = elementLabel(el).toLowerCase()
        if (!val.includes(lowerText)) continue
      }
      if (visibleRect(target, el) === null) continue
      return el
    }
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
  const lowerText = text ? text.toLowerCase() : ''
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    const pathnameOk = !pathname || target.location.pathname === pathname
    if (pathnameOk) {
      const selectorOk = !selector || target.document.querySelector(selector) !== null
      if (selectorOk) {
        const textOk =
          !text || (target.document.body?.innerText ?? '').toLowerCase().includes(lowerText)
        if (textOk) {
          return {
            matched: true,
            pathname: target.location.pathname,
          }
        }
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
        consoleErrorCount,
      }
    }

    case 'ui.snapshot': {
      const maxNodes =
        typeof params.maxNodes === 'number' && Number.isFinite(params.maxNodes)
          ? Math.max(1, Math.min(300, Math.floor(params.maxNodes)))
          : DEFAULT_MAX_SNAPSHOT_NODES
      const filterText = typeof params.filter === 'string' ? params.filter.trim().toLowerCase() : ''
      refRegistry.clear()
      const nodes: Record<string, unknown>[] = []
      const matches = doc.querySelectorAll(INTERACTIVE_SELECTOR)
      const count = matches.length
      let totalVisible = 0
      for (let index = 0; index < count; index += 1) {
        const el = matches[index]
        const rect = visibleRect(target, el)
        if (rect === null) continue
        if (filterText && !elementLabel(el).toLowerCase().includes(filterText)) continue
        const visibleIndex = totalVisible
        totalVisible += 1
        if (visibleIndex >= maxNodes) continue
        const ref = `e${visibleIndex + 1}`
        refRegistry.set(ref, new WeakRef(el))
        nodes.push(summarizeElement(el, ref, rect))
      }
      return {
        pathname: target.location.pathname,
        search: target.location.search,
        title: doc.title,
        totalVisible,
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
      return { entries: consoleEntries(level, limit), totalBuffered: consoleSize }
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
      const matches = doc.querySelectorAll(selector)
      const totalMatches = matches.length
      const count = Math.min(maxNodes, totalMatches)
      const nodes: Record<string, unknown>[] = []
      for (let index = 0; index < count; index += 1) {
        nodes.push(summarizeElement(matches[index]))
      }
      return {
        selector,
        totalMatches,
        nodes,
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
  const lifecycle: BridgeLifecycle = { stopped: false }
  activeLifecycle = lifecycle
  lifecycle.cleanupConsole = installConsoleCapture(target, lifecycle)

  void listen<ControlRequestPayload>(DEV_CONTROL_UI_REQUEST_EVENT, ({ payload }) => {
    if (lifecycle.stopped) return
    if (!payload || typeof payload.requestId !== 'string' || typeof payload.method !== 'string') {
      return
    }
    void dispatchUiCommand(target, payload.method, payload.params ?? {})
      .then((result) => {
        if (lifecycle.stopped) return undefined
        return invoke('desktop_dev_control_reply', {
          requestId: payload.requestId,
          ok: true,
          result,
        }).catch(ignoreReplyError)
      })
      .catch((error) => {
        if (lifecycle.stopped) return undefined
        const message = error instanceof Error ? error.message : String(error)
        return invoke('desktop_dev_control_reply', {
          requestId: payload.requestId,
          ok: false,
          error: message,
        }).catch(ignoreReplyError)
      })
  })
    .then((unsubscribe) => {
      if (lifecycle.stopped) unsubscribe()
      else lifecycle.unsubscribe = unsubscribe
    })
    .catch(() => undefined)
}

/**
 * Stops the Adea (Dev) renderer control bridge, restoring console and window capture and
 * detaching the shell listener. Safe when the bridge was never started.
 */
export function stopDevControlBridge(): void {
  const lifecycle = activeLifecycle
  if (!lifecycle) return
  activeLifecycle = undefined
  started = false
  lifecycle.stopped = true
  lifecycle.cleanupConsole?.()
  lifecycle.cleanupConsole = undefined
  const unsubscribe = lifecycle.unsubscribe
  lifecycle.unsubscribe = undefined
  try {
    unsubscribe?.()
  } catch {
    // The listener is detached even when a shell's unsubscribe callback throws.
  }
  resetBridgeState()
}
