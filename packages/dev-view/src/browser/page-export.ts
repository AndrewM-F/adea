/*
 * Saves what the browser pane shows: the page's last frame, as a PNG or as a one-page PDF. The
 * runtime's screenshot returns a reference for agents, not the image, so both exports read the
 * frame the pane already drew.
 */

/** A file name from the page's address: `localhost-3000.png`, `example.com-docs.pdf`. */
export function pageExportName(url: string | undefined, extension: 'png' | 'pdf'): string {
  let base = 'page'
  try {
    if (url) {
      const parsed = new URL(url)
      const path = parsed.pathname.replace(/\/+$/, '').replace(/^\/+/, '')
      base = [parsed.host, path].filter(Boolean).join('-')
    }
  } catch {
    // Not a URL: keep the generic name.
  }
  const safe = base
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return `${safe || 'page'}.${extension}`
}

const encoder = new TextEncoder()

/**
 * A one-page PDF holding a JPEG at its own size (one image pixel per point). Hand-written: the
 * image is embedded as-is (DCTDecode), so the file is the JPEG plus a few hundred bytes.
 */
export function jpegToPdf(jpeg: Uint8Array, width: number, height: number): Uint8Array {
  const w = Math.max(1, Math.round(width))
  const h = Math.max(1, Math.round(height))
  const content = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`
  const chunks: Uint8Array[] = []
  const offsets: number[] = []
  let length = 0
  const push = (part: string | Uint8Array) => {
    const bytes = typeof part === 'string' ? encoder.encode(part) : part
    chunks.push(bytes)
    length += bytes.length
  }
  const object = (id: number, body: string | (string | Uint8Array)[]) => {
    offsets[id] = length
    push(`${id} 0 obj\n`)
    for (const part of Array.isArray(body) ? body : [body]) push(part)
    push('\nendobj\n')
  }
  push('%PDF-1.4\n')
  object(1, '<< /Type /Catalog /Pages 2 0 R >>')
  object(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  object(
    3,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`
  )
  object(4, [
    `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
    jpeg,
    '\nendstream',
  ])
  object(5, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`)
  const xref = length
  push(`xref\n0 6\n0000000000 65535 f \n`)
  for (let id = 1; id <= 5; id += 1) push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`)
  push(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
  const out = new Uint8Array(length)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('The page frame could not be read.'))),
      type,
      quality
    )
  )
}

function download(blob: Blob, name: string): void {
  const href = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = href
  link.download = name
  link.rel = 'noopener'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(href), 30_000)
}

/** Saves the canvas's frame as a PNG. */
export async function exportCanvasPng(canvas: HTMLCanvasElement, name: string): Promise<void> {
  download(await canvasBlob(canvas, 'image/png'), name)
}

/** Saves the canvas's frame as a one-page PDF. */
export async function exportCanvasPdf(canvas: HTMLCanvasElement, name: string): Promise<void> {
  const jpeg = new Uint8Array(await (await canvasBlob(canvas, 'image/jpeg', 0.92)).arrayBuffer())
  const pdf = jpegToPdf(jpeg, canvas.width, canvas.height)
  download(new Blob([pdf as BlobPart], { type: 'application/pdf' }), name)
}
