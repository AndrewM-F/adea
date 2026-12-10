// Ensure the smoke proof can run independently on a clean Docker host. Pulls
// use the same pinned digest, fallback policy and total budget as provisioning.
import { spawnSync } from 'node:child_process'
import { captureProvisioningImage, startFromCaptureImage } from './capture-provisioning.ts'

/**
 * Only the bounded Docker command and the pinned-image retry seam are injectable.
 * @param {{
 *   spawn?: (
 *     command: string,
 *     args: string[],
 *     options: { encoding: 'utf8', killSignal: 'SIGKILL', timeout: number }
 *   ) => ReturnType<typeof startFromCaptureImage>,
 *   start?: typeof startFromCaptureImage
 * }} [options]
 */
export function ensureSmokeImage({ spawn = spawnSync, start = startFromCaptureImage } = {}) {
  const inspect = spawn('docker', ['image', 'inspect', captureProvisioningImage], {
    encoding: 'utf8',
    killSignal: 'SIGKILL',
    timeout: 30_000,
  })
  if (inspect.error) throw inspect.error
  if (inspect.status === 0) return captureProvisioningImage

  let selected
  const result = start((image, remainingMs) => {
    if (remainingMs <= 0) return { status: 1, stdout: '', stderr: 'image pull deadline expired' }
    const pulled = spawn('docker', ['pull', image], {
      encoding: 'utf8',
      killSignal: 'SIGKILL',
      timeout: remainingMs,
    })
    if (!pulled.error && pulled.status === 0) selected = image
    return pulled
  })
  if (result.error) throw result.error
  if (result.status !== 0 || !selected) {
    throw new Error(`smoke image pull failed: ${result.stderr?.trim() || `exit ${result.status}`}`)
  }
  return selected
}
