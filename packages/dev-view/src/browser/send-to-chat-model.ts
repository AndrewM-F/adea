/*
 * Send to chat: what the browser pane hands the chat in front of the person, as files the chat's
 * tray stages for the next message. Pure, so every rule here is tested without a page:
 *
 * - A picked element becomes a Markdown context file (page address, a selector that finds it,
 *   role and accessible name, box, key computed styles and bounded outer HTML) beside a cropped
 *   image of it.
 * - A screenshot is one image. Annotations become one image per distinct view with their marks
 *   drawn in and numbered, plus one Markdown file with every note and its coordinates.
 * - Nothing secret rides along: addresses lose their user info and the values of query
 *   parameters that look like credentials; markup loses scripts, event handlers, secret-looking
 *   attribute values, form values and long inline data. Cookies, storage and request headers
 *   are never read in the first place.
 */
import type {
  BrowserAnnotation,
  BrowserCapture,
  BrowserCapturedElement,
  BrowserInspection,
} from '@adea-ai/types/dev-runtime'

/**
 * Bytes one image may take. A message carries at most 256 KiB of files, so an element's crop and
 * its context, plus a screenshot, still fit one message.
 */
export const CHAT_IMAGE_BYTES = 112 * 1024
/** Outer HTML kept in an element's context file. */
export const CONTEXT_HTML_CHARS = 6000
/** A message carries at most four files: three annotation images and their notes. */
export const ANNOTATION_IMAGES_MAX = 3

const SECRET_WORDS = new Set([
  'token',
  'secret',
  'password',
  'passwd',
  'pwd',
  'pass',
  'auth',
  'authorization',
  'session',
  'sessionid',
  'sid',
  'csrf',
  'xsrf',
  'nonce',
  'integrity',
  'signature',
  'sig',
  'key',
  'apikey',
  'credential',
  'credentials',
  'jwt',
  'bearer',
  'code',
  'ticket',
  'otp',
])
/** Words that name a secret in a query, but in markup mostly name ordinary data. */
const QUERY_ONLY_WORDS = new Set(['code', 'sig', 'sid', 'ticket', 'key', 'pass'])
const REDACTED = 'redacted'

/** The words of a name: `X-Amz-Signature`, `access_token` and `apiKey` all split. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

/** Whether a query parameter or attribute name looks like it carries a credential. */
export function looksSecret(name: string, where: 'query' | 'attribute' = 'query'): boolean {
  return nameWords(name).some(
    (word) => SECRET_WORDS.has(word) && (where === 'query' || !QUERY_ONLY_WORDS.has(word))
  )
}

/** An address safe to show an agent: no user info, credential-looking query values redacted. */
export function safePageUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return raw.slice(0, 2048)
  }
  url.username = ''
  url.password = ''
  for (const name of Array.from(new Set(url.searchParams.keys())))
    if (looksSecret(name)) url.searchParams.set(name, REDACTED)
  // A fragment carrying parameters (OAuth implicit flow) is dropped whole.
  if (/[=&]/.test(url.hash)) url.hash = ''
  return url.toString().slice(0, 2048)
}

function redactUrlValue(value: string): string {
  if (!/^(?:https?:)?\/\//i.test(value) && !value.startsWith('/') && !value.includes('?'))
    return value
  const [base, query = ''] = value.split('?', 2) as [string, string?]
  if (!query) return value
  const [params, hash = ''] = query.split('#', 2) as [string, string?]
  const kept = params
    .split('&')
    .map((pair) => {
      const [name = ''] = pair.split('=', 1)
      return looksSecret(decodeURIComponentSafe(name)) ? `${name}=${REDACTED}` : pair
    })
    .join('&')
  return `${base}?${kept}${hash ? `#${hash}` : ''}`
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const URL_ATTRIBUTES = new Set(['href', 'src', 'action', 'formaction', 'poster', 'srcset', 'data'])

/**
 * Outer HTML an agent may read: scripts and styles emptied, event handlers dropped, values of
 * secret-looking attributes, form fields and credential query parameters redacted, long inline
 * data shortened, and the whole cut at `max` characters on a tag boundary where it can be.
 */
export function sanitizeElementHtml(html: string, max = CONTEXT_HTML_CHARS): string {
  let out = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)/gi, '<script></script>')
    .replace(/<noscript\b[^>]*>[\s\S]*?(?:<\/noscript\s*>|$)/gi, '<noscript></noscript>')
    .replace(/<template\b[^>]*>[\s\S]*?(?:<\/template\s*>|$)/gi, '<template></template>')
  // A page's markup arrives bounded, so its last tag may be unfinished: that is left out.
  out = out.replace(/<[a-z][^\s<>/"']*(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*(?:"[^"]*|'[^']*)?)?$/i, '')
  // A quoted value may hold angle brackets.
  out = out.replace(
    /<([a-z][^\s<>/"']*)(\s(?:[^<>"']|"[^"]*"|'[^']*')*?)?(\/?)>/gi,
    (_tag, name: string, attrs = '', slash: string) => {
      const tag = name.toLowerCase()
      const kept: string[] = []
      const pattern = /([^\s"'=<>/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g
      for (const match of (attrs as string).matchAll(pattern)) {
        const attribute = match[1]!
        const lower = attribute.toLowerCase()
        const rawValue = match[2]
        if (lower.startsWith('on')) continue
        if (rawValue === undefined) {
          kept.push(attribute)
          continue
        }
        const quote = rawValue.startsWith('"') || rawValue.startsWith("'") ? rawValue[0]! : '"'
        let value =
          rawValue.startsWith('"') || rawValue.startsWith("'") ? rawValue.slice(1, -1) : rawValue
        if (looksSecret(attribute, 'attribute')) value = REDACTED
        else if (lower === 'value' && (tag === 'input' || tag === 'textarea')) value = REDACTED
        else if (URL_ATTRIBUTES.has(lower)) {
          if (/^data:/i.test(value) && value.length > 128)
            value = `${value.slice(0, value.indexOf(',') + 1)}[${value.length} characters]`
          else
            value = value
              .split(',')
              .map((part) => redactUrlValue(part.trim()))
              .join(', ')
        } else if (value.length > 512) value = `${value.slice(0, 512)}…`
        kept.push(
          `${attribute}=${quote}${value.replaceAll(quote, quote === '"' ? '&quot;' : '&#39;')}${quote}`
        )
      }
      return `<${name}${kept.length > 0 ? ` ${kept.join(' ')}` : ''}${slash}>`
    }
  )
  if (out.length <= max) return out
  const cut = out.lastIndexOf('>', max)
  return `${out.slice(0, cut > max / 2 ? cut + 1 : max)}\n<!-- cut at ${max} of ${out.length} characters -->`
}

function cleanName(value: string): string {
  return value
    .replace(/[^A-Za-z0-9._ -]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .trim()
}

/** A display file name the attachment store takes: letters, digits, dot, space, _ and -. */
export function chatFileName(url: string | undefined, label: string, extension: string): string {
  let site = 'page'
  try {
    if (url) {
      const parsed = new URL(url)
      site = parsed.host || parsed.protocol.replace(':', '') || 'page'
    }
  } catch {
    // Not a URL: the generic name.
  }
  const base = cleanName(`${cleanName(site)} ${cleanName(label)}`)
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 100)
  return `${base || 'page'}${extension}`
}

function fence(body: string, language: string): string {
  const longest = Math.max(0, ...Array.from(body.matchAll(/`+/g), (match) => match[0].length))
  const marks = '`'.repeat(Math.max(3, longest + 1))
  return `${marks}${language}\n${body}${body.endsWith('\n') ? '' : '\n'}${marks}`
}

const round = (value: number) => Math.round(value * 10) / 10

/** The element a context file describes: the capture's own reading, or the picker's when absent. */
export function capturedElementOf(
  inspection: BrowserInspection | undefined,
  capture: Pick<BrowserCapture, 'element'> | undefined
): BrowserCapturedElement | undefined {
  if (capture?.element) return capture.element
  const element = inspection?.element
  if (!element) return undefined
  return {
    selector: element.selector,
    tag: element.tag,
    ...(inspection.role ? { role: inspection.role } : {}),
    ...(inspection.name ? { name: inspection.name } : {}),
    html: element.html,
    text: element.text,
    box: inspection.bounds ?? { x: 0, y: 0, width: 0, height: 0 },
    styles: {},
  }
}

/** The Markdown context file for a picked element. */
export function elementContextMarkdown(input: {
  url: string
  title?: string
  element: BrowserCapturedElement
  image?: Readonly<{ name: string; width: number; height: number }>
}): string {
  const { element } = input
  const lines = [
    `# Element on ${safePageUrl(input.url)}`,
    '',
    ...(input.title ? [`Page title: ${input.title.slice(0, 200)}`] : []),
    `Selector: \`${element.selector.replaceAll('`', '\\`')}\``,
    `Tag: ${element.tag}`,
    ...(element.role ? [`Role: ${element.role}`] : []),
    ...(element.name ? [`Accessible name: ${element.name.slice(0, 300)}`] : []),
    `Box (CSS px, viewport): x ${round(element.box.x)}, y ${round(element.box.y)}, ${round(
      element.box.width
    )} x ${round(element.box.height)}`,
    ...(input.image
      ? [`Image: ${input.image.name} (${input.image.width} x ${input.image.height} px)`]
      : []),
  ]
  const styles = Object.entries(element.styles).filter(
    ([, value]) => value !== '' && value !== 'none' && value !== 'normal' && value !== 'auto'
  )
  if (styles.length > 0)
    lines.push(
      '',
      '## Computed styles',
      '',
      ...styles.map(([name, value]) => `- ${name}: ${value}`)
    )
  const text = element.text.trim()
  if (text) lines.push('', '## Text', '', fence(text.slice(0, 1000), 'text'))
  const html = sanitizeElementHtml(element.html)
  if (html) lines.push('', '## Outer HTML', '', fence(html, 'html'))
  return `${lines.join('\n')}\n`
}

/** What a terminal gets for a picked element: one line to find it, then its markup. */
export function elementTerminalText(url: string, element: BrowserCapturedElement): string {
  const page = url ? safePageUrl(url) : ''
  const html = sanitizeElementHtml(element.html, 2000)
  return [`${page ? `${page} ` : ''}element \`${element.selector}\``, html || undefined]
    .filter(Boolean)
    .join('\n')
}

export type AnnotationShot = Readonly<{
  annotation: BrowserAnnotation
  capture: BrowserCapture
}>

export type AnnotationGroup = Readonly<{
  /** The capture the marks are drawn on: the first one taken of this view. */
  capture: BrowserCapture
  marks: readonly Readonly<{ number: number; annotation: BrowserAnnotation }>[]
}>

/** Annotations of one view (same address, scroll and size) share an image. */
function viewKey(capture: BrowserCapture): string {
  const page = capture.page
  return JSON.stringify([
    page.url,
    Math.round(page.scrollX),
    Math.round(page.scrollY),
    Math.round(page.width),
    Math.round(page.height),
  ])
}

/** Groups annotations by view, numbering marks in the order they were made. */
export function groupAnnotationShots(shots: readonly AnnotationShot[]): readonly AnnotationGroup[] {
  const groups = new Map<
    string,
    { capture: BrowserCapture; marks: AnnotationGroup['marks'][number][] }
  >()
  shots.forEach((shot, index) => {
    const key = viewKey(shot.capture)
    const group = groups.get(key) ?? { capture: shot.capture, marks: [] }
    group.marks.push({ number: index + 1, annotation: shot.annotation })
    groups.set(key, group)
  })
  return [...groups.values()]
}

export type DrawnMark =
  | Readonly<{ number: number; kind: 'rect'; x: number; y: number; width: number; height: number }>
  | Readonly<{ number: number; kind: 'point'; x: number; y: number }>

/** Where each mark is drawn on an image of `width` x `height` pixels. */
export function annotationMarks(
  group: AnnotationGroup,
  width: number,
  height: number
): readonly DrawnMark[] {
  return group.marks.map(({ number, annotation }) =>
    annotation.kind === 'rect' && annotation.width !== undefined && annotation.height !== undefined
      ? {
          number,
          kind: 'rect',
          x: annotation.x * width,
          y: annotation.y * height,
          width: annotation.width * width,
          height: annotation.height * height,
        }
      : { number, kind: 'point', x: annotation.x * width, y: annotation.y * height }
  )
}

/** The notes file for a batch of annotations: each mark's number, kind, place and note. */
export function annotationContextMarkdown(
  groups: readonly AnnotationGroup[],
  images: readonly string[]
): string {
  const lines = ['# Annotations', '']
  groups.forEach((group, index) => {
    const page = group.capture.page
    lines.push(
      `## ${images[index] ?? `View ${index + 1}`}`,
      '',
      `Page: ${safePageUrl(page.url)}`,
      `Viewport: ${round(page.width)} x ${round(page.height)} CSS px, scrolled to ${round(
        page.scrollX
      )}, ${round(page.scrollY)}`,
      ''
    )
    for (const { number, annotation } of group.marks) {
      const x = round(annotation.x * page.width)
      const y = round(annotation.y * page.height)
      const place =
        annotation.kind === 'rect' &&
        annotation.width !== undefined &&
        annotation.height !== undefined
          ? `region at x ${x}, y ${y}, ${round(annotation.width * page.width)} x ${round(
              annotation.height * page.height
            )} CSS px`
          : `point at x ${x}, y ${y} CSS px`
      const note = annotation.text?.trim()
      lines.push(`${number}. ${place}${note ? `: ${note.replaceAll('\n', ' ')}` : ''}`)
    }
    lines.push('')
  })
  return lines.join('\n')
}

/** Base64 to bytes, without trusting the input to be canonical. */
export function base64Bytes(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** The extension a capture's media type is saved under. */
export function captureExtension(contentType: string): string {
  return contentType === 'image/png' ? '.png' : contentType === 'image/webp' ? '.webp' : '.jpg'
}
