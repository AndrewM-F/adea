// Agent images: an upload is kept on this device, and without one the lead shows Octy and every
// other Agent the bot icon. The DOM is registered before the components load because Solid's
// browser build decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { OCTY_FACE_SRC } = await import('@adea-ai/app-ui/lib/octy')
const {
  AGENT_AVATARS_STORAGE_KEY,
  AgentAvatarMark,
  agentAvatarSrc,
  normalizeAgentAvatars,
  readAgentAvatars,
  setAgentAvatar,
  uploadedAgentAvatar,
} = await import('../../src/agent-avatars')
const { ConversationAvatar } = await import('../../src/conversation-avatar')

const PHOTO = 'data:image/webp;base64,UklGRg=='
const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  setAgentAvatar('agent-1', '')
  setAgentAvatar('lead', '')
  flush()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

describe('agent avatars', () => {
  test('the lead defaults to Octy and any other Agent to the bot icon', () => {
    expect(agentAvatarSrc({ id: 'lead', isWorkspaceLead: true })).toBe(OCTY_FACE_SRC)
    expect(agentAvatarSrc({ id: 'agent-1' })).toBeUndefined()
    expect(agentAvatarSrc(undefined)).toBeUndefined()
  })

  test('an Agent that lives with a provider shows its icon until it has a picture', () => {
    const grok = { id: 'agent-1', external: { provider: 'grok_bot' as const } }
    expect(agentAvatarSrc(grok)).toBe('/third-party/grok-bot-avatar.svg')
    expect(agentAvatarSrc({ id: 'dot', external: { provider: 'openai_dot' } })).toBe(
      '/third-party/openai-dot-avatar.svg'
    )
    setAgentAvatar('agent-1', PHOTO)
    flush()
    expect(agentAvatarSrc(grok)).toBe(PHOTO)
  })

  test('an upload wins over the stored reference and the default, and removing it restores them', () => {
    setAgentAvatar('lead', PHOTO)
    setAgentAvatar('agent-1', PHOTO)
    flush()
    expect(agentAvatarSrc({ id: 'lead', isWorkspaceLead: true })).toBe(PHOTO)
    expect(agentAvatarSrc({ id: 'agent-1', avatarRef: 'https://example.test/a.png' })).toBe(PHOTO)
    expect(readAgentAvatars()).toEqual({ lead: PHOTO, 'agent-1': PHOTO })
    setAgentAvatar('lead', '')
    setAgentAvatar('agent-1', '')
    flush()
    expect(uploadedAgentAvatar('agent-1')).toBe('')
    expect(agentAvatarSrc({ id: 'lead', isWorkspaceLead: true })).toBe(OCTY_FACE_SRC)
    expect(agentAvatarSrc({ id: 'agent-1', avatarRef: 'https://example.test/a.png' })).toBe(
      'https://example.test/a.png'
    )
    expect(localStorage.getItem(AGENT_AVATARS_STORAGE_KEY)).toBeNull()
  })

  test('a stored record keeps only well-formed images', () => {
    expect(
      normalizeAgentAvatars({
        good: PHOTO,
        remote: 'https://example.test/a.png',
        'bad id!': PHOTO,
        script: 'data:text/html;base64,AAAA',
      })
    ).toEqual({ good: PHOTO })
    expect(normalizeAgentAvatars([PHOTO])).toEqual({})
    expect(normalizeAgentAvatars('nope')).toEqual({})
  })

  test('a new image is kept when the device already holds as many as it keeps', () => {
    const full = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`old-${i}`, PHOTO]))
    for (const id of Object.keys(full)) setAgentAvatar(id, PHOTO)
    setAgentAvatar('agent-1', PHOTO)
    flush()
    expect(uploadedAgentAvatar('agent-1')).toBe(PHOTO)
    expect(readAgentAvatars()['agent-1']).toBe(PHOTO)
    // The one set longest ago makes room.
    expect(Object.keys(readAgentAvatars())).toHaveLength(200)
    expect(uploadedAgentAvatar('old-0')).toBe('')
    for (const id of Object.keys(full)) setAgentAvatar(id, '')
  })

  test('the mark draws the image, or the bot icon without one', () => {
    const host = document.createElement('div')
    document.body.append(host)
    disposers.push(
      render(
        () => (
          <>
            <AgentAvatarMark src={PHOTO} class="size-4" />
            <AgentAvatarMark class="size-4" />
          </>
        ),
        host
      )
    )
    expect(host.querySelectorAll('img[data-agent-avatar]').length).toBe(1)
    expect(host.querySelectorAll('svg').length).toBe(1)
  })

  test('external agent icons render themed marks instead of white-backed images', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const grokSrc = agentAvatarSrc({ id: 'grok-1', external: { provider: 'grok_bot' } })
    const dotSrc = agentAvatarSrc({ id: 'dot-1', external: { provider: 'openai_dot' } })
    disposers.push(
      render(
        () => (
          <>
            <AgentAvatarMark src={grokSrc} class="size-4" />
            <AgentAvatarMark src={dotSrc} class="size-4" />
            <ConversationAvatar kind="agent" avatarRef={grokSrc} />
            <ConversationAvatar kind="agent" avatarRef={dotSrc} />
          </>
        ),
        host
      )
    )
    expect(host.querySelectorAll('img').length).toBe(0)
    expect(host.querySelectorAll('[data-external-agent-mark="grok_bot"]').length).toBe(2)
    expect(host.querySelectorAll('[data-external-agent-mark="openai_dot"]').length).toBe(2)
  })
})
