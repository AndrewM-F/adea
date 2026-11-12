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
  test('groups each harness under its name with its own default first', () => {
    const options = newThreadModelOptions([
      installation('claude-code', [{ id: 'sonnet', displayName: 'Sonnet' }]),
      installation('opencode', [{ id: 'opencode-go/mimo', displayName: 'MiMo' }]),
    ])
    expect(options.map((option) => [option.provider, option.label])).toEqual([
      ['Claude Code', 'Claude Code: workspace default'],
      ['Claude Code', 'Sonnet'],
      ['OpenCode', 'OpenCode: workspace default'],
      ['OpenCode', 'MiMo'],
    ])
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
    expect(options).toHaveLength(2)
    expect(new Set(options.map((option) => option.id)).size).toBe(2)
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
