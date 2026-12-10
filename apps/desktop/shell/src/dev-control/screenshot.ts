// Captures a PNG screenshot of the Adea (Dev) window on macOS for agent visual verification.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { withTelemetryOptOut } from '../telemetry-opt-out'

export type ScreenshotResult = Readonly<{
  ok: true
  path: string
  mimeType: 'image/png'
  bytes: number
  windowId?: number
  base64?: string
}>

function findMacWindowIdForPid(pid: number): number | undefined {
  // Query CoreGraphics window list for the largest on-screen layer-0 window owned by `pid`.
  const jxa = [
    'ObjC.import("CoreGraphics");',
    'const list = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID));',
    `const matches = (list || []).filter(w => w.kCGWindowOwnerPID === ${pid} && w.kCGWindowLayer === 0 && w.kCGWindowBounds && w.kCGWindowBounds.Width > 100 && w.kCGWindowBounds.Height > 100);`,
    'matches.sort((a, b) => (b.kCGWindowBounds.Width * b.kCGWindowBounds.Height) - (a.kCGWindowBounds.Width * a.kCGWindowBounds.Height));',
    'matches[0] ? String(matches[0].kCGWindowNumber) : "";',
  ].join(' ')
  const res = Bun.spawnSync(['osascript', '-l', 'JavaScript', '-e', jxa], {
    env: withTelemetryOptOut(process.env),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (res.exitCode !== 0) return undefined
  const parsed = Number.parseInt(res.stdout.toString().trim(), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

export function captureDevWindowScreenshot(input: {
  pid?: number
  outputPath?: string
  includeBase64?: boolean
  platform?: NodeJS.Platform
}): ScreenshotResult {
  const platform = input.platform ?? process.platform
  if (platform !== 'darwin') {
    throw new Error(`Window screenshot is currently supported on macOS only (got ${platform}).`)
  }
  const targetPath =
    input.outputPath?.trim() ||
    join(tmpdir(), `adea-dev-screenshot-${randomUUID().slice(0, 8)}.png`)
  mkdirSync(dirname(targetPath), { recursive: true })

  const pid = input.pid ?? process.pid
  const windowId = findMacWindowIdForPid(pid)
  const args = windowId
    ? ['-x', '-o', '-l', String(windowId), targetPath]
    : ['-x', '-m', targetPath]

  const capture = Bun.spawnSync(['screencapture', ...args], {
    env: withTelemetryOptOut(process.env),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (capture.exitCode !== 0) {
    const stderr = capture.stderr.toString().trim()
    throw new Error(
      `screencapture failed (exit ${capture.exitCode})${stderr ? `: ${stderr}` : '. Grant Screen Recording permission to Adea (Dev) or the terminal.'}`
    )
  }

  const bytes = statSync(targetPath).size
  return {
    ok: true,
    path: targetPath,
    mimeType: 'image/png',
    bytes,
    ...(windowId ? { windowId } : {}),
    ...(input.includeBase64 ? { base64: readFileSync(targetPath).toString('base64') } : {}),
  }
}
