import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

// The page's module pulls in Solid web components, which need a document at import.
GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const { newThreadModelOptions } = await import('../src/components/dev-session-launch')

const installation = (
  family: string,
  models: readonly { id: string; displayName: string; capabilities?: readonly string[] }[] = []
) => ({
  id: `install-${family}`,
  family,
  name: family,
  acp: false,
  models: models.map((model) => ({ capabilities: [], ...model })),
})

describe('New Thread model options', () => {
  test('groups each harness under its name with only its models; Workspace default is the footer', () => {
    const options = newThreadModelOptions([
      installation('claude-code', [{ id: 'sonnet', displayName: 'Sonnet' }]),
      installation('opencode', [{ id: 'opencode-go/mimo', displayName: 'MiMo' }]),
      installation('cursor'),
    ])
    expect(options.map((option) => [option.provider, option.label])).toEqual([
      ['Claude Code', 'Sonnet'],
      ['OpenCode', 'MiMo'],
      // A harness that lists no models offers its own default, so its tab is never empty.
      ['Cursor', 'Default model'],
    ])
    expect(options.map((option) => option.label)).not.toContain('Workspace default')
  })

  test('lists the harnesses in the order arranged in Settings, whatever order they were found in', () => {
    const options = newThreadModelOptions(
      [installation('claude-code'), installation('cursor'), installation('opencode')],
      ['opencode', 'cursor', 'claude-code']
    )
    expect(options.map((option) => option.provider)).toEqual(['OpenCode', 'Cursor', 'Claude Code'])
  })

  test('offers effort only where the harness takes it', () => {
    const [claude, opencode] = newThreadModelOptions([
      installation('claude-code'),
      installation('opencode'),
    ])
    expect(
      claude?.efforts?.map((effort) => (typeof effort === 'string' ? effort : effort.id))
    ).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(opencode?.efforts).toBeUndefined()
  })

  test('lists a harness installed twice once', () => {
    const options = newThreadModelOptions([
      installation('pi', [{ id: 'a', displayName: 'A' }]),
      installation('pi', [{ id: 'a', displayName: 'A' }]),
    ])
    expect(options).toHaveLength(1)
    expect(new Set(options.map((option) => option.id)).size).toBe(1)
  })
})

describe('New Thread launch choice', () => {
  test('a model offered by a second installation of a family launches on that installation', async () => {
    const { deviceLaunchChoice } = await import('../src/lib/dev-launch-decision')
    const first = { ...installation('pi', [{ id: 'a', displayName: 'A' }]), id: 'pi-1' }
    const second = { ...installation('pi', [{ id: 'b', displayName: 'B' }]), id: 'pi-2' }
    const choice = deviceLaunchChoice([first, second], { harnessId: 'pi', modelId: 'b' })
    expect(choice?.installation.id).toBe('pi-2')
    expect(choice?.modelId).toBe('b')
    expect(deviceLaunchChoice([first, second], { harnessId: 'pi' })?.installation.id).toBe('pi-1')
  })
})
