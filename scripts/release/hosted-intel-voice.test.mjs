import { expect, test } from 'bun:test'
import { hostedIntelVoiceRoot } from '../../apps/desktop/scripts/hosted-intel-voice-root.mjs'

test('the SDK override is absent elsewhere and refused outside the trusted Intel job', () => {
  expect(hostedIntelVoiceRoot({})).toBeUndefined()
  const env = { ADEA_VERIFIED_INTEL_VOICE_DIR: '/tmp/undeclared' }
  expect(() => hostedIntelVoiceRoot(env)).toThrow('Unexpected Intel-only')
})
