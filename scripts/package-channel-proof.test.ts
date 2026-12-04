import { expect, test } from 'bun:test'
import { PROOF_IMAGES, collectSteps, main, prove } from './package-channel-proof'

test('the proof turns step markers into steps and fails the step that was running', () => {
  const output = '::step install\nok\n::step upgrade\nE: signature check failed\n'
  expect(collectSteps(output, [], false)).toEqual([
    { name: 'install', ok: true },
    { name: 'upgrade', ok: false, detail: output.trim().split('\n').slice(-15).join('\n') },
  ])
  expect(collectSteps('::step install\n::step done\n', [], true)).toEqual([
    { name: 'install', ok: true },
    { name: 'done', ok: true },
  ])
  // A container that never started still records a failed step.
  expect(collectSteps('no such image', [], false)).toEqual([
    { name: 'start', ok: false, detail: 'no such image' },
  ])
})

test('the proof images come from mirrors other than Docker Hub and cover each channel', () => {
  expect(Object.keys(PROOF_IMAGES).toSorted()).toEqual(['apt', 'rpm'])
  for (const image of Object.values(PROOF_IMAGES).flat())
    expect(image.startsWith('docker.io/') || !image.includes('/')).toBe(false)
  expect(PROOF_IMAGES.apt.some((image) => image.includes('debian'))).toBe(true)
  expect(PROOF_IMAGES.apt.some((image) => image.includes('ubuntu'))).toBe(true)
  expect(PROOF_IMAGES.rpm.some((image) => image.includes('fedora'))).toBe(true)
})

test('the proof refuses a relative output and a feed without both tags', async () => {
  await expect(prove({ channels: ['apt'], out: 'relative' })).rejects.toThrow(
    'Expected an absolute output directory'
  )
  await expect(
    prove({
      channels: ['apt'],
      out: '/nonexistent/out',
      feed: 'https://adea.dev/',
      tags: ['v1.0.0'],
    })
  ).rejects.toThrow('--feed needs --from <tag> and --to <tag>')
  await expect(
    prove({
      channels: ['rpm'],
      out: '/nonexistent/out',
      feed: 'https://adea.dev/',
      tags: ['v1.0.0', 'latest'],
    })
  ).rejects.toThrow('--feed needs --from <tag> and --to <tag>')
})

test('the proof command line names its channels', async () => {
  const errors: string[] = []
  const error = console.error
  console.error = (...args: unknown[]) => void errors.push(args.join(' '))
  try {
    expect(await main(['pacman', '/tmp/out'])).toBe(2)
    expect(await main(['apt'])).toBe(2)
    expect(errors.at(-1)).toStartWith('Usage: package-channel-proof.ts <apt|rpm|all>')
  } finally {
    console.error = error
  }
})
