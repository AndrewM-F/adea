/*
 * Window capture review (adea#406), the parts tested without a page: what the review says about a
 * capture, the file name it gets in the chat's tray, and which chat it goes to.
 */
import {
  chooseSendTarget,
  type SendTargetCandidate,
  type SendTargetChoice,
} from '../browser/send-target-model'

/** What the shell hands over with a capture (window-capture.ts). */
export type WindowCaptureMetadata = Readonly<{
  capturedAt: string
  width: number
  height: number
  bytes: number
  method: 'macos_screencapture' | 'hyprshot' | 'x11_import'
  appName: string | null
  windowTitle: string | null
  accessibilityStatus: 'unavailable' | 'included'
}>

export type WindowCaptureImage = Readonly<{
  contentType: 'image/png'
  contentBase64: string
  metadata: WindowCaptureMetadata
}>

/** The shell's capture commands the review uses. */
export type WindowCaptureReviewService = Readonly<{
  take(captureId: string): Promise<WindowCaptureImage>
  discard(captureId: string): Promise<void>
}>

/** One line about the capture: its size and when it was taken. */
export function captureSummary(metadata: WindowCaptureMetadata, locale?: string): string {
  const time = new Date(metadata.capturedAt)
  const at = Number.isNaN(time.getTime())
    ? ''
    : ` · ${time.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}`
  const name = metadata.windowTitle ?? metadata.appName
  return `${name ? `${name} · ` : ''}${metadata.width} × ${metadata.height}${at}`
}

/** What the review says it did not read, so nobody assumes more went along than the pixels. */
export function captureContextNote(metadata: WindowCaptureMetadata): string | undefined {
  if (metadata.accessibilityStatus === 'included') return undefined
  return metadata.appName || metadata.windowTitle
    ? 'Only the image is attached. Accessibility text is not read.'
    : 'Only the image is attached. The window’s name and accessibility text are not read.'
}

/** The tray's file name: the letters the attachment store takes, stamped with the time. */
export function captureFileName(metadata: WindowCaptureMetadata): string {
  const stamp = metadata.capturedAt.replace(/\.\d+Z$/, 'Z').replace(/[^0-9TZ]/g, '')
  return `Window capture ${stamp || 'now'}.jpg`
}

/** Window capture always carries an image, so only a chat that takes files can receive it. */
export function captureTarget<T extends SendTargetCandidate>(
  candidates: readonly T[]
): SendTargetChoice<T> {
  return chooseSendTarget(candidates, { needsFiles: true })
}
