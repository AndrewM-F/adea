import { expect, test } from 'bun:test'

import { checkInstalledVoicePins, checkVoicePins } from './check-voice-package-pins'

const framework = '@adea-ai/app-framework'
const voice = '@adea-ai/voice'

function check(version: string, voiceVersion: string, breaking?: 'web' | 'workspace' | 'nested') {
  const deps = { [framework]: version, [voice]: voiceVersion }
  const installed = { name: framework, version, dependencies: { [voice]: voiceVersion } }
  const desktop = { dependencies: { ...deps } }
  const web = { dependencies: { ...deps } }
  const workspace = { dependencies: { ...deps } }
  const packages: Parameters<typeof checkVoicePins>[2]['packages'] = {
    [framework]: [`${framework}@${version}`, null, installed, 'fixture'],
    [voice]: [`${voice}@${voiceVersion}`, null, {}, 'fixture'],
  }
  if (breaking === 'web') web.dependencies[voice] = '0.9.0'
  if (breaking === 'workspace') workspace.dependencies[voice] = '0.9.0'
  if (breaking === 'nested')
    packages[`${framework}/${voice}`] = [`${voice}@0.9.0`, null, {}, 'fixture']
  checkVoicePins(
    installed,
    { 'apps/desktop': desktop, 'apps/web': web },
    {
      workspaces: { 'apps/desktop': desktop, 'apps/web': workspace },
      packages,
    }
  )
}

test('allows a future compatible exact pair without any hard-coded versions', () => {
  expect(() => check('0.61.3', '0.6.1')).not.toThrow()
  expect(() => check('0.62.0', '0.7.0')).not.toThrow()
})

test('rejects independent app and lock changes or a nested duplicate', () => {
  expect(() => check('0.61.3', '0.6.1', 'web')).toThrow('apps/web')
  expect(() => check('0.61.3', '0.6.1', 'workspace')).toThrow('apps/web')
  expect(() => check('0.61.3', '0.6.1', 'nested')).toThrow('one compatible Voice')
  expect(() => check('0.62.0', '^0.7.0')).toThrow('one exact Voice')
})

test('reads and validates the actual installed Framework and the frozen checkout pins', async () => {
  await expect(checkInstalledVoicePins()).resolves.toBeUndefined()
})
