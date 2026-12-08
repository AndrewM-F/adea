import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { capsuleUrl, downloadCapsule } from './hosted-intel-voice.mjs'
import { hostedIntelVoiceRoot } from '../../apps/desktop/scripts/hosted-intel-voice-root.mjs'

const payload = 'synthetic ciphertext'
const digest = createHash('sha256').update(payload).digest('hex')

async function request(url, options) {
  expect(url).toBe(capsuleUrl)
  expect(options.redirect).toBe('error')
  expect(options.headers).toBeUndefined()
  return new Response(payload)
}

test('Intel input accepts only exact ciphertext from the exact anonymous GitLab reference', async () => {
  expect((await downloadCapsule(capsuleUrl, digest, request)).toString()).toBe(payload)
  await expect(downloadCapsule(capsuleUrl, 'f'.repeat(64), request)).rejects.toThrow(
    'digest mismatch'
  )
  for (const bad of [
    capsuleUrl + '?key=1',
    capsuleUrl + '#fragment',
    capsuleUrl.replace('gitlab.com', 'gitlab.com.example'),
    capsuleUrl.replace('/0.4.0/', '/0.4.1/'),
  ]) {
    await expect(downloadCapsule(bad, digest, request)).rejects.toThrow('exact Intel Voice capsule')
  }
  await expect(
    downloadCapsule(capsuleUrl, digest, async () => new Response('redirect', { status: 302 }))
  ).rejects.toThrow('unavailable')
})

test('the SDK override is absent elsewhere and refused outside the trusted Intel job', () => {
  expect(hostedIntelVoiceRoot({})).toBeUndefined()
  const env = { ADEA_VERIFIED_INTEL_VOICE_DIR: '/tmp/undeclared' }
  expect(() => hostedIntelVoiceRoot(env)).toThrow('Unexpected Intel-only')
})
