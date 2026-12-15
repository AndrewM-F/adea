/*
 * The pixel work "Send to chat" does in the pane: drawing annotation marks into a capture and
 * re-encoding it under the chat's byte limit, and putting a capture on the clipboard. The marks
 * take the theme's own colours, read from a probe element, so they follow the theme.
 */
import type { BrowserCapture } from '@adea-ai/types/dev-runtime'

import { base64Bytes, type DrawnMark } from './send-to-chat-model'

function blobOf(bytes: Uint8Array, type: string): Blob {
  return new Blob([bytes as BlobPart], { type })
}

/** The capture's bytes, as the host sent them. */
export function captureBytes(capture: BrowserCapture): Uint8Array {
  return base64Bytes(capture.contentBase64)
}

function themeColor(className: string, fallbackProperty: 'color'): string {
  const probe = document.createElement('span')
  probe.className = className
  probe.hidden = true
  document.body.append(probe)
  const value = getComputedStyle(probe)[fallbackProperty]
  probe.remove()
  return value
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('The image could not be encoded.'))),
      type,
      quality
    )
  )
}

async function bitmapOf(capture: BrowserCapture): Promise<ImageBitmap> {
  return createImageBitmap(blobOf(captureBytes(capture), capture.screenshot.contentType))
}

function drawMarks(
  context: CanvasRenderingContext2D,
  marks: readonly DrawnMark[],
  scale: number
): void {
  const stroke = themeColor('text-primary', 'color')
  const label = themeColor('text-primary-foreground', 'color')
  const line = Math.max(2, Math.round(2 * scale))
  const radius = Math.max(9, Math.round(10 * scale))
  context.lineWidth = line
  context.font = `600 ${Math.round(radius * 1.1)}px system-ui, sans-serif`
  context.textAlign = 'center'
  context.textBaseline = 'middle'
  for (const mark of marks) {
    context.strokeStyle = stroke
    let badgeX = mark.x
    let badgeY = mark.y
    if (mark.kind === 'rect') {
      context.strokeRect(mark.x, mark.y, mark.width, mark.height)
      badgeX = mark.x + radius
      badgeY = mark.y + radius
    }
    context.beginPath()
    context.arc(badgeX, badgeY, radius, 0, Math.PI * 2)
    context.fillStyle = stroke
    context.fill()
    context.fillStyle = label
    context.fillText(String(mark.number), badgeX, badgeY + 1)
  }
}

const QUALITIES = [0.85, 0.75, 0.62, 0.5] as const

/**
 * Encodes what `draw` paints as JPEG under `maxBytes`, smaller each round: lower quality first,
 * then four fifths of the size. `draw` paints at the round's size.
 */
async function encodeUnder(
  bitmap: ImageBitmap,
  draw: (context: CanvasRenderingContext2D, width: number, height: number) => void,
  maxBytes: number,
  failure: string
): Promise<Readonly<{ bytes: Uint8Array; width: number; height: number }>> {
  let width = bitmap.width
  let height = bitmap.height
  for (let round = 0; round < 5; round += 1) {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('This view cannot draw images.')
    draw(context, width, height)
    for (const quality of QUALITIES) {
      const blob = await canvasBlob(canvas, 'image/jpeg', quality)
      if (blob.size <= maxBytes)
        return { bytes: new Uint8Array(await blob.arrayBuffer()), width, height }
    }
    width = Math.max(1, Math.round(width * 0.8))
    height = Math.max(1, Math.round(height * 0.8))
  }
  throw new Error(failure)
}

/**
 * Draws numbered marks into a capture and encodes it as JPEG under `maxBytes`, smaller each
 * round. Marks are drawn at the image's own size, so `scale` sizes their lines for it.
 */
export async function burnMarks(
  capture: BrowserCapture,
  marks: (width: number, height: number) => readonly DrawnMark[],
  maxBytes: number
): Promise<Readonly<{ bytes: Uint8Array; width: number; height: number }>> {
  const bitmap = await bitmapOf(capture)
  try {
    return await encodeUnder(
      bitmap,
      (context, width, height) => {
        context.drawImage(bitmap, 0, 0, width, height)
        drawMarks(context, marks(width, height), Math.max(1, width / 1200))
      },
      maxBytes,
      'The annotated image does not fit the chat limit.'
    )
  } finally {
    bitmap.close()
  }
}

/** Any image as a JPEG under `maxBytes` (a window capture headed for a chat draft). */
export async function fitImageUnder(
  bytes: Uint8Array,
  contentType: string,
  maxBytes: number
): Promise<Readonly<{ bytes: Uint8Array; width: number; height: number }>> {
  const bitmap = await createImageBitmap(blobOf(bytes, contentType))
  try {
    return await encodeUnder(
      bitmap,
      (context, width, height) => context.drawImage(bitmap, 0, 0, width, height),
      maxBytes,
      'The image does not fit the chat limit.'
    )
  } finally {
    bitmap.close()
  }
}

/** A capture as a PNG, the one image type every clipboard takes. */
export async function capturePng(capture: BrowserCapture): Promise<Blob> {
  if (capture.screenshot.contentType === 'image/png')
    return blobOf(captureBytes(capture), 'image/png')
  const bitmap = await bitmapOf(capture)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0)
    return await canvasBlob(canvas, 'image/png')
  } finally {
    bitmap.close()
  }
}

/**
 * Puts an image on the clipboard. Called in the click itself: the clipboard item takes the
 * still-pending PNG, so the copy keeps the click's permission while the capture is taken.
 */
export function copyImageLater(png: Promise<Blob>): Promise<void> {
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    png.catch(() => undefined)
    return Promise.reject(new Error('This view cannot copy images.'))
  }
  return navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
}
