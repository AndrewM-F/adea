/**
 * The locked-down frame a widget runs in. A widget is HTML an agent wrote, so nothing of it is ever
 * put into the app's document, and it gets no network:
 *
 * - The outer frame is ours: `sandbox="allow-scripts"`, so it has an origin of its own and reaches
 *   no storage, cookie, sign-in or object of the app. Its policy is in its own text.
 * - The widget's page is a second frame inside it, sandboxed the same way. A `srcdoc` page inherits
 *   the policy of the page that holds it, so the widget starts under ours before its first byte
 *   runs, and `frame-src 'none'` on the holder stops it from navigating itself to an address with
 *   what it knows in it. That is why there are two frames.
 *
 * No engine we ship on has a policy for WebRTC, which can send packets on its own, so a script of
 * ours removes it before the widget's first script, and removes any frame the widget adds, because a
 * new frame would have it again.
 *
 * The outer frame only passes messages. Every message from it is untrusted (`widgetMessage`).
 */
import type { WidgetAnswer, WidgetErrorReport } from '@adea-ai/types/roam/widgets'

export const WIDGET_CHANNEL = 'pi.html-widgets'
const LOAD = 'adea.widget-load'
const HOLDER_READY = 'adea.widget-holder-ready'

/** Everything a widget may load comes with its page. */
export const WIDGET_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

export const WIDGET_SANDBOX = 'allow-scripts'

/** The outer frame's page, the same for every widget. */
export const WIDGET_HOLDER = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${WIDGET_POLICY}"><meta http-equiv="x-dns-prefetch-control" content="off"><meta name="referrer" content="no-referrer"><style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%}</style></head><body><script>(() => {
  let inner
  addEventListener('message', (event) => {
    if (event.source === parent) {
      if (event.data && event.data.kind === '${LOAD}') {
        if (inner) return
        inner = document.createElement('iframe')
        inner.setAttribute('sandbox', '${WIDGET_SANDBOX}')
        inner.setAttribute('referrerpolicy', 'no-referrer')
        inner.title = event.data.title
        inner.srcdoc = event.data.html
        document.body.append(inner)
      } else if (inner) inner.contentWindow.postMessage(event.data, '*')
    } else if (inner && event.source === inner.contentWindow) parent.postMessage(event.data, '*')
  })
  parent.postMessage({ kind: '${HOLDER_READY}' }, '*')
})()</script></body></html>`

const WIDGET_GUARD = `<script>(() => {
  const drop = (owner, names) => { for (const name of names) { try { delete owner[name] } catch {} if (name in owner) Object.defineProperty(owner, name, { value: undefined }) } }
  drop(globalThis, ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection', 'RTCDataChannel', 'RTCIceTransport', 'WebTransport'])
  drop(Element.prototype, ['setHTMLUnsafe'])
  drop(ShadowRoot.prototype, ['setHTMLUnsafe'])
  drop(Document, ['parseHTMLUnsafe'])
  const Observer = MutationObserver
  const frames = 'iframe,frame,object,embed,fencedframe,portal'
  const query = DocumentFragment.prototype.querySelectorAll
  const queryDocument = Document.prototype.querySelectorAll
  const detach = Element.prototype.remove
  const watch = (root, find) => {
    const clear = () => { for (const one of find.call(root, frames)) detach.call(one) }
    new Observer(clear).observe(root, { childList: true, subtree: true })
  }
  watch(document, queryDocument)
  const attach = Element.prototype.attachShadow
  Element.prototype.attachShadow = function attachShadow(init) {
    const root = attach.call(this, init)
    watch(root, query)
    return root
  }
})()</script>`

/** The page with our guard before its first script; a doctype stays first, so the page keeps its mode. */
export function widgetLoad(html: string, title: string) {
  // A comment may match in one way only: many of them would hold up the app otherwise.
  const doctype =
    /^(?:\s|<!--(?:(?!-->)[\s\S])*-->)*<!doctype\s+html\b[^>]*>/i.exec(html)?.[0] ?? ''
  return { kind: LOAD, html: doctype + WIDGET_GUARD + html.slice(doctype.length), title }
}
export const isHolderReady = (data: unknown): boolean =>
  typeof data === 'object' && data !== null && (data as { kind?: unknown }).kind === HOLDER_READY

/** Whether a page speaks the version of Roam's widget messages this code knows. */
export const speaksWidgetChannel = (html: string): boolean =>
  html.includes(`const channel = ${JSON.stringify(WIDGET_CHANNEL)}`) &&
  html.includes('"__piWidgetState"') &&
  html.includes('state-module')

export type WidgetMessage =
  | Readonly<{ kind: 'ready' }>
  | Readonly<{ kind: 'error'; report: WidgetErrorReport }>
  | Readonly<{ kind: 'answer'; answer: WidgetAnswer }>
  | Readonly<{ kind: 'send'; id: string; json: string }>
  | Readonly<{ kind: 'change'; id: string; ops: readonly unknown[] }>
  | Readonly<{ kind: 'presence'; json: string }>

const ERROR_MAX = 2000
const ANSWER_MAX = 1024 * 1024
const OPS_MAX = 4096
const PRESENCE_MAX = 4 * 1024
const SEND_MAX = 64 * 1024
const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 64
/** `String` of an object from a widget may throw. */
const words = (value: unknown): string => (typeof value === 'object' ? '' : String(value ?? ''))
const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max

/** A widget's message with every field checked, or nothing for anything else. */
export function widgetMessage(data: unknown): WidgetMessage | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const message = data as Record<string, unknown>
  if (message.channel !== WIDGET_CHANNEL) return undefined
  const { id } = message
  switch (message.kind) {
    case 'ready':
      return { kind: 'ready' }
    case 'error': {
      if (typeof message.text !== 'string' || message.text === '') return undefined
      const { source } = message
      const kind = source === 'console' || source === 'blocked' ? source : 'uncaught'
      return { kind: 'error', report: { kind, text: message.text.slice(0, ERROR_MAX) } }
    }
    case 'answer':
      if (!isId(id)) return undefined
      if (message.ok === false)
        return {
          kind: 'answer',
          answer: { id, ok: false, error: words(message.error).slice(0, ERROR_MAX) },
        }
      if (message.ok !== true) return undefined
      if (message.json === undefined) return { kind: 'answer', answer: { id, ok: true } }
      return isText(message.json, ANSWER_MAX)
        ? { kind: 'answer', answer: { id, ok: true, json: message.json } }
        : { kind: 'answer', answer: { id, ok: false, error: 'The value is too large' } }
    case 'send':
      return isId(id) && isText(message.json, SEND_MAX)
        ? { kind: 'send', id, json: message.json }
        : undefined
    case 'change':
      return isId(id) &&
        Array.isArray(message.ops) &&
        message.ops.length > 0 &&
        message.ops.length <= OPS_MAX
        ? { kind: 'change', id, ops: message.ops }
        : undefined
    case 'presence-set':
      return isText(message.json, PRESENCE_MAX)
        ? { kind: 'presence', json: message.json }
        : undefined
    default:
      return undefined
  }
}
