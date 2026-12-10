import { expect, test } from 'bun:test'
import { captureProvisioningImage, startFromCaptureImage } from '../smoke/capture-provisioning.ts'
import { ensureSmokeImage } from '../smoke/disposable-postgres-image.mjs'

const ok = { status: 0, stdout: '', stderr: '' }
const missing = { status: 1, stdout: '', stderr: 'No such image' }

test('uses an already-local canonical image without pulling', () => {
  const calls: string[][] = []
  const image = ensureSmokeImage({
    spawn: (_command, args) => {
      calls.push(args)
      return ok
    },
  })
  expect(image).toBe(captureProvisioningImage)
  expect(calls).toEqual([['image', 'inspect', captureProvisioningImage]])
})

test('pulls the pinned image when missing, with a bounded command', () => {
  const calls: { args: string[]; timeout: number }[] = []
  const image = ensureSmokeImage({
    spawn: (_command, args, options) => {
      calls.push({ args, timeout: options.timeout })
      return args[0] === 'image' ? missing : ok
    },
  })
  expect(image).toBe(captureProvisioningImage)
  expect(calls.map((call) => call.args)).toEqual([
    ['image', 'inspect', captureProvisioningImage],
    ['pull', captureProvisioningImage],
  ])
  expect(calls.every((call) => call.timeout > 0 && call.timeout <= 120_000)).toBe(true)
})

test('uses the same pinned fallback after a registry rate limit', () => {
  const calls: string[][] = []
  const image = ensureSmokeImage({
    spawn: (_command, args) => {
      calls.push(args)
      if (args[0] === 'image') return missing
      return args[1] === captureProvisioningImage
        ? { status: 1, stdout: '', stderr: '429 Too Many Requests' }
        : ok
    },
    start: (attempt) =>
      startFromCaptureImage(
        (reference, remainingMs) => {
          const pulled = attempt(reference, remainingMs)
          // `ImageCommandResult` spells a missing error as `null`; the start result as `undefined`.
          return { ...pulled, error: pulled.error ?? undefined }
        },
        { backoffMs: [] }
      ),
  })
  expect(image).toStartWith('mirror.gcr.io/')
  expect(image.split('@')[1]).toBe(captureProvisioningImage.split('@')[1])
  expect(calls[2]).toEqual(['pull', image])
})

test('inspection errors and failed pulls fail instead of creating containers', () => {
  expect(() =>
    ensureSmokeImage({ spawn: () => ({ ...missing, error: new Error('timeout') }) })
  ).toThrow('timeout')
  expect(() => ensureSmokeImage({ spawn: () => missing })).toThrow('smoke image pull failed')
})
