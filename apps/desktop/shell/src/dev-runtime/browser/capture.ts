// Fitted captures for "send to chat": a screenshot of the visible area, the whole page or one
// element, scaled and re-encoded by Chrome itself until it fits the chat attachment byte limit,
// plus, for an element, what an agent needs to find and change it.
//
// - Everything goes through the lane's own CDP connection (`Page.captureScreenshot` with a clip
//   and a scale, `captureBeyondViewport` for a full page or an element partly out of view), so
//   the image is the page as Chrome lays it out, at device scale when that fits.
// - The element is read in an isolated world: the page's own scripts cannot stand in for these
//   reads. Its outer HTML is a scrubbed clone: no scripts, no event handlers, and no value of an
//   attribute whose name looks like a secret, so a page that writes a token into its markup does
//   not hand it to the chat. Cookies, storage and request headers are never read.
// - The selector is data: it reaches `Runtime.evaluate` only as a JSON string literal.

export type CdpCall = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>

export type CaptureMode = 'viewport' | 'full_page' | 'element'

export type CaptureRect = Readonly<{ x: number; y: number; width: number; height: number }>

export type FittedCaptureInput = Readonly<{
  mode: CaptureMode
  /** The element to crop to (mode `element`). */
  selector?: string
  /** A viewport-relative area to crop to when no selector is given or it no longer matches. */
  clip?: CaptureRect
  /** The byte budget the encoded image must fit. */
  maxBytes: number
  /** Names the isolated world, so two lanes never share one. */
  worldName: string
}>

type CapturedElement = Readonly<{
  selector: string
  tag: string
  role?: string
  name?: string
  html: string
  text: string
  box: CaptureRect
  styles: Readonly<Record<string, string>>
}>

export type FittedCapture = Readonly<{
  bytes: Uint8Array
  format: 'png' | 'jpeg'
  width: number
  height: number
  page: Readonly<{
    url: string
    title: string
    width: number
    height: number
    scrollX: number
    scrollY: number
    deviceScaleFactor: number
  }>
  clip: CaptureRect
  scale: number
  element?: CapturedElement
}>

export class CaptureError extends Error {
  readonly code: 'not_found' | 'invalid_state' | 'limit_exceeded'
  constructor(code: CaptureError['code'], message: string) {
    super(message)
    this.name = 'CaptureError'
    this.code = code
  }
}

/** The longest image side and the pixel count a chat image needs; models downscale past this. */
export const CAPTURE_MAX_EDGE = 4096
export const CAPTURE_MAX_PIXELS = 2_400_000
/** A full page taller than this many CSS pixels is cut here. */
export const CAPTURE_MAX_PAGE_HEIGHT = 16_384
/** Small images try PNG first: text stays sharp and they usually fit. */
const PNG_PIXELS_MAX = 400_000
const JPEG_QUALITIES = [85, 72, 60, 48] as const
const SCALE_STEP = 0.75
const SCALE_ROUNDS = 6
const ELEMENT_PADDING = 8

/** The size an encoded PNG or JPEG declares, read from its header. */
export function encodedImageSize(
  bytes: Uint8Array
): Readonly<{ width: number; height: number }> | undefined {
  const u16 = (at: number) => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0)
  const u32 = (at: number) => u16(at) * 65_536 + u16(at + 2)
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50)
    return { width: u32(16), height: u32(20) }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let at = 2
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) return undefined
      const marker = bytes[at + 1] ?? 0
      const length = u16(at + 2)
      // SOF0-SOF15 carry the frame size; DHT (C4), JPG (C8) and DAC (CC) do not.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
        return { width: u16(at + 7), height: u16(at + 5) }
      at += 2 + length
    }
  }
  return undefined
}

/**
 * The scale (image pixels per CSS pixel) a region starts at: device scale when that fits the
 * edge and pixel limits, less otherwise.
 */
export function initialCaptureScale(region: CaptureRect, deviceScaleFactor: number): number {
  const longest = Math.max(region.width, region.height, 1)
  const area = Math.max(region.width * region.height, 1)
  return Math.min(
    Math.max(deviceScaleFactor, 0.25),
    CAPTURE_MAX_EDGE / longest,
    Math.sqrt(CAPTURE_MAX_PIXELS / area)
  )
}

/** The encodings to try at one scale, smallest promise of quality loss first. */
export function captureAttempts(
  region: CaptureRect,
  scale: number
): readonly Readonly<{ format: 'png' | 'jpeg'; quality?: number }>[] {
  const pixels = region.width * scale * (region.height * scale)
  return [
    ...(pixels <= PNG_PIXELS_MAX ? [{ format: 'png' as const }] : []),
    ...JPEG_QUALITIES.map((quality) => ({ format: 'jpeg' as const, quality })),
  ]
}

const SENSITIVE_ATTRIBUTE =
  '(token|secret|passw|auth|session|csrf|xsrf|nonce|integrity|api[-_]?key|signature|credential)'

/**
 * Describes the element for a chat message. A constant function called on the node, in an
 * isolated world. The selector it returns is checked to find exactly this element.
 */
const DESCRIBE_FOR_CHAT = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  if (!element) return null;
  const escape = (value) => (globalThis.CSS && CSS.escape ? CSS.escape(value) : value);
  const unique = (selector) => {
    try { const found = document.querySelectorAll(selector); return found.length === 1 && found[0] === element; }
    catch { return false; }
  };
  const quoted = (value) => JSON.stringify(String(value));
  const tag = element.tagName.toLowerCase();
  const candidates = [];
  for (const name of ['data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy']) {
    const value = element.getAttribute(name);
    if (value && value.length <= 128) candidates.push('[' + name + '=' + quoted(value) + ']');
  }
  if (element.id && element.id.length <= 128) candidates.push('#' + escape(element.id));
  for (const name of ['name', 'aria-label', 'placeholder', 'title']) {
    const value = element.getAttribute(name);
    if (value && value.length <= 128) candidates.push(tag + '[' + name + '=' + quoted(value) + ']');
  }
  const step = (node) => {
    if (node.id && node.id.length <= 128) return '#' + escape(node.id);
    let part = node.tagName.toLowerCase();
    for (const name of Array.from(node.classList).slice(0, 2)) part += '.' + escape(name);
    const parent = node.parentElement;
    if (parent) {
      const same = Array.from(parent.children).filter((child) => child.tagName === node.tagName);
      if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
    }
    return part;
  };
  const parts = [];
  for (let node = element; node && node.nodeType === 1 && parts.length < 8; node = node.parentElement) {
    parts.unshift(step(node));
    if (node.id || node.tagName === 'BODY') break;
  }
  candidates.push(parts.join(' > '));
  const selector = (candidates.find(unique) || parts.join(' > ')).slice(0, 1024);
  const clone = element.cloneNode(true);
  const sensitive = /${SENSITIVE_ATTRIBUTE}/i;
  const scrub = (node) => {
    for (const child of Array.from(node.querySelectorAll ? node.querySelectorAll('script, noscript, template') : [])) child.textContent = '';
    for (const each of [node, ...Array.from(node.querySelectorAll ? node.querySelectorAll('*') : [])]) {
      if (!each.attributes) continue;
      for (const attribute of Array.from(each.attributes)) {
        const name = attribute.name.toLowerCase();
        if (name.startsWith('on')) each.removeAttribute(attribute.name);
        else if (sensitive.test(name)) each.setAttribute(attribute.name, '[redacted]');
        else if (name === 'value' && each.tagName === 'INPUT' && !['checkbox', 'radio', 'submit', 'button', 'reset'].includes((each.getAttribute('type') || '').toLowerCase())) each.setAttribute('value', '[redacted]');
      }
    }
  };
  scrub(clone);
  const rect = element.getBoundingClientRect();
  const computed = getComputedStyle(element);
  const styles = {};
  for (const property of ${JSON.stringify([
    'display',
    'position',
    'box-sizing',
    'width',
    'height',
    'margin',
    'padding',
    'border',
    'border-radius',
    'color',
    'background-color',
    'background-image',
    'font-family',
    'font-size',
    'font-weight',
    'line-height',
    'letter-spacing',
    'text-align',
    'opacity',
    'z-index',
    'overflow',
    'flex-direction',
    'justify-content',
    'align-items',
    'gap',
    'grid-template-columns',
    'box-shadow',
    'transform',
    'cursor',
    'visibility',
  ])}) {
    const value = computed.getPropertyValue(property);
    if (value) styles[property] = value.slice(0, 512);
  }
  const text = (element.innerText || element.textContent || '').trim();
  return {
    selector,
    tag,
    role: (element.getAttribute('role') || '').slice(0, 128),
    name: (element.getAttribute('aria-label') || '').slice(0, 2048),
    html: clone.outerHTML.slice(0, 8192),
    text: text.slice(0, 2048),
    box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    styles,
  };
}`

type Described = {
  selector: string
  tag: string
  role: string
  name: string
  html: string
  text: string
  box: CaptureRect
  styles: Record<string, string>
}

type LayoutMetrics = {
  cssLayoutViewport?: {
    pageX?: number
    pageY?: number
    clientWidth?: number
    clientHeight?: number
  }
  cssContentSize?: { width?: number; height?: number }
}

const finite = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

function validRect(rect: CaptureRect | undefined): rect is CaptureRect {
  return (
    rect !== undefined &&
    [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
    rect.width >= 1 &&
    rect.height >= 1
  )
}

async function isolatedWorld(cdp: CdpCall, worldName: string): Promise<number | undefined> {
  const tree = await cdp<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree')
  const frameId = tree.frameTree?.frame?.id
  if (typeof frameId !== 'string') return undefined
  const world = await cdp<{ executionContextId?: number }>('Page.createIsolatedWorld', {
    frameId,
    worldName,
    grantUniveralAccess: false,
  })
  return typeof world.executionContextId === 'number' ? world.executionContextId : undefined
}

async function evaluateValue<T>(
  cdp: CdpCall,
  contextId: number | undefined,
  expression: string
): Promise<T | undefined> {
  const result = await cdp<{ result?: { value?: T } }>('Runtime.evaluate', {
    expression,
    returnByValue: true,
    ...(contextId === undefined ? {} : { contextId }),
  })
  return result.result?.value
}

async function describeElement(
  cdp: CdpCall,
  contextId: number | undefined,
  selector: string
): Promise<CapturedElement | undefined> {
  if (
    selector.length === 0 ||
    selector.length > 1024 ||
    [...selector].some((character) => character.charCodeAt(0) < 32 || character === '\u007f')
  )
    throw new CaptureError('invalid_state', 'selector is not a bounded single-line string')
  const found = await cdp<{ result?: { objectId?: string } }>('Runtime.evaluate', {
    expression: `document.querySelector(${JSON.stringify(selector)})`,
    returnByValue: false,
    ...(contextId === undefined ? {} : { contextId }),
  })
  const objectId = found.result?.objectId
  if (!objectId) return undefined
  try {
    const described = await cdp<{ result?: { value?: Described | null } }>(
      'Runtime.callFunctionOn',
      { objectId, functionDeclaration: DESCRIBE_FOR_CHAT, returnByValue: true }
    )
    const value = described.result?.value
    if (!value || typeof value.tag !== 'string' || !validRect(value.box)) return undefined
    let role = value.role || undefined
    let name = value.name || undefined
    // Chrome's own computed role and accessible name, when the accessibility tree answers.
    try {
      const node = await cdp<{ node?: { backendNodeId?: number } }>('DOM.describeNode', {
        objectId,
      })
      if (typeof node.node?.backendNodeId === 'number') {
        const tree = await cdp<{
          nodes?: { role?: { value?: unknown }; name?: { value?: unknown } }[]
        }>('Accessibility.getPartialAXTree', {
          backendNodeId: node.node.backendNodeId,
          fetchRelatives: false,
        })
        const first = tree.nodes?.[0]
        if (typeof first?.role?.value === 'string' && first.role.value.length > 0)
          role = first.role.value.slice(0, 128)
        if (typeof first?.name?.value === 'string' && first.name.value.length > 0)
          name = first.name.value.slice(0, 2048)
      }
    } catch {
      // The DOM attributes above stand in.
    }
    const styles: Record<string, string> = {}
    for (const [property, styleValue] of Object.entries(value.styles ?? {}).slice(0, 48))
      if (/^[a-z-]{1,64}$/.test(property) && typeof styleValue === 'string')
        styles[property] = styleValue.slice(0, 512)
    return {
      selector: String(value.selector).slice(0, 1024) || selector,
      tag: value.tag.slice(0, 64),
      ...(role ? { role } : {}),
      ...(name ? { name } : {}),
      html: String(value.html ?? '').slice(0, 8192),
      text: String(value.text ?? '').slice(0, 2048),
      box: value.box,
      styles,
    }
  } finally {
    await cdp('Runtime.releaseObject', { objectId }).catch(() => undefined)
  }
}

/**
 * Captures the asked-for area and re-encodes it, smaller each round, until it fits the budget.
 * Refuses `limit_exceeded` rather than return an image over the budget.
 */
export async function captureFitted(
  cdp: CdpCall,
  input: FittedCaptureInput
): Promise<FittedCapture> {
  const contextId = await isolatedWorld(cdp, input.worldName)
  const metrics = await cdp<LayoutMetrics>('Page.getLayoutMetrics')
  const layout = metrics.cssLayoutViewport ?? {}
  const scrollX = finite(layout.pageX)
  const scrollY = finite(layout.pageY)
  const viewWidth = Math.max(1, finite(layout.clientWidth, 1))
  const viewHeight = Math.max(1, finite(layout.clientHeight, 1))
  const contentWidth = Math.max(viewWidth, finite(metrics.cssContentSize?.width, viewWidth))
  const contentHeight = Math.max(viewHeight, finite(metrics.cssContentSize?.height, viewHeight))
  const deviceScaleFactor = Math.min(
    8,
    Math.max(
      0.25,
      finite(await evaluateValue<number>(cdp, contextId, 'window.devicePixelRatio'), 1)
    )
  )
  const url = String((await evaluateValue<string>(cdp, contextId, 'location.href')) ?? '')
  const title = String((await evaluateValue<string>(cdp, contextId, 'document.title')) ?? '')

  let element: CapturedElement | undefined
  let region: CaptureRect
  if (input.mode === 'viewport') {
    region = { x: scrollX, y: scrollY, width: viewWidth, height: viewHeight }
  } else if (input.mode === 'full_page') {
    region = {
      x: 0,
      y: 0,
      width: contentWidth,
      height: Math.min(contentHeight, CAPTURE_MAX_PAGE_HEIGHT),
    }
  } else {
    element = input.selector ? await describeElement(cdp, contextId, input.selector) : undefined
    const box = element?.box ?? (validRect(input.clip) ? input.clip : undefined)
    if (!box) throw new CaptureError('not_found', 'the element is no longer on the page')
    const left = Math.max(0, box.x + scrollX - ELEMENT_PADDING)
    const top = Math.max(0, box.y + scrollY - ELEMENT_PADDING)
    const right = Math.min(contentWidth, box.x + scrollX + box.width + ELEMENT_PADDING)
    const bottom = Math.min(contentHeight, box.y + scrollY + box.height + ELEMENT_PADDING)
    region = { x: left, y: top, width: right - left, height: bottom - top }
    if (!validRect(region)) throw new CaptureError('not_found', 'the element has no visible area')
  }

  const beyondViewport =
    input.mode === 'full_page' ||
    region.x < scrollX ||
    region.y < scrollY ||
    region.x + region.width > scrollX + viewWidth ||
    region.y + region.height > scrollY + viewHeight
  let scale = initialCaptureScale(region, deviceScaleFactor)
  for (let round = 0; round < SCALE_ROUNDS; round += 1) {
    for (const attempt of captureAttempts(region, scale)) {
      const shot = await cdp<{ data?: string }>('Page.captureScreenshot', {
        format: attempt.format,
        ...(attempt.quality === undefined ? {} : { quality: attempt.quality }),
        // The clip's scale multiplies the device scale Chrome already renders at.
        clip: { ...region, scale: scale / deviceScaleFactor },
        captureBeyondViewport: beyondViewport,
        fromSurface: true,
      })
      if (typeof shot.data !== 'string' || shot.data.length === 0)
        throw new CaptureError('invalid_state', 'Chrome returned no image')
      const bytes = new Uint8Array(Buffer.from(shot.data, 'base64'))
      if (bytes.byteLength > input.maxBytes) continue
      const size = encodedImageSize(bytes) ?? {
        width: Math.max(1, Math.round(region.width * scale)),
        height: Math.max(1, Math.round(region.height * scale)),
      }
      return {
        bytes,
        format: attempt.format,
        width: size.width,
        height: size.height,
        page: {
          url,
          title,
          width: viewWidth,
          height: viewHeight,
          scrollX,
          scrollY,
          deviceScaleFactor,
        },
        clip: region,
        scale: size.width / region.width,
        ...(element ? { element } : {}),
      }
    }
    scale *= SCALE_STEP
  }
  throw new CaptureError('limit_exceeded', 'the capture does not fit the chat attachment limit')
}
