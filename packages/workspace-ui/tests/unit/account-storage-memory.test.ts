// The desktop window lives on through a sign-out and the next sign-in. Deleting the account's
// stored state is not enough there: a module that read it once still shows it to the next account,
// and its next save writes the last account's values back under the new owner.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { flush } = await import('solid-js')
const { reconcileAccountStorage, resetAccountStorageForTests, signOutAccountStorage } =
  await import('../../src/account-storage')
const { AGENT_AVATARS_STORAGE_KEY, setAgentAvatar, uploadedAgentAvatar } =
  await import('../../src/agent-avatars')
const { launchSelectionMemory, rememberLaunchEffort, rememberLaunchSelection } =
  await import('../../src/launch-selection-memory')
const { octyDefaultPayer, setOctyDefaultPayer } = await import('../../src/octy-payer')
const {
  addPromptTemplate,
  PROMPT_TEMPLATES_STORAGE_KEY,
  promptTemplates,
  subscribePromptTemplates,
} = await import('../../src/prompt-templates')
const { pinnedSubtasksModel, pinSubtasksModel } = await import('../../src/subtasks-model-pin')

const ALICE = 'a600cca8-0000-4000-8000-000000000001'
const BOB = 'd8371d8f-0000-4000-8000-000000000002'
/** A workspace both accounts belong to. */
const SHARED = 'workspace-shared'
const PHOTO = 'data:image/webp;base64,UklGRg=='

const signIn = (principalId: string) =>
  reconcileAccountStorage({ authenticated: true, principalId, signedOutIsFinal: false })
const settled = async () => {
  await Promise.resolve()
  flush()
}

/** Two ways from Alice to Bob in one window: signing out first, or straight over. */
const SWITCHES = [
  [
    'a sign-out',
    async () => {
      signOutAccountStorage()
      await settled()
      signIn(BOB)
    },
  ],
  ['a direct switch', async () => signIn(BOB)],
] as const

beforeEach(async () => {
  signOutAccountStorage()
  await settled()
  localStorage.clear()
  resetAccountStorageForTests()
  signIn(ALICE)
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

describe('what a window remembers of the last account', () => {
  for (const [name, change] of SWITCHES) {
    test(`prompt templates are gone after ${name}, and not saved again`, async () => {
      addPromptTemplate({ title: 'Alice', prompt: 'Private to Alice' })
      let said = 0
      const stop = subscribePromptTemplates(() => (said += 1))
      await change()
      await settled()
      expect(promptTemplates()).toEqual([])
      expect(said).toBeGreaterThan(0)
      stop()
      addPromptTemplate({ title: 'Bob', prompt: 'Hello' })
      expect(localStorage.getItem(PROMPT_TEMPLATES_STORAGE_KEY)).not.toContain('Alice')
    })

    test(`agent images are gone after ${name}, and not saved again`, async () => {
      setAgentAvatar('alice-agent', PHOTO)
      flush()
      expect(uploadedAgentAvatar('alice-agent')).toBe(PHOTO)
      await change()
      await settled()
      expect(uploadedAgentAvatar('alice-agent')).toBe('')
      setAgentAvatar('bob-agent', PHOTO)
      expect(JSON.parse(localStorage.getItem(AGENT_AVATARS_STORAGE_KEY)!)).toEqual({
        'bob-agent': PHOTO,
      })
    })

    test(`the payer and model picks of a shared workspace are gone after ${name}`, async () => {
      setOctyDefaultPayer(SHARED, 'hq_managed')
      pinSubtasksModel(SHARED, { connectionRef: 'alice-key', providerModel: 'model' })
      rememberLaunchSelection({ harnessId: 'codex', modelId: 'alice-model' })
      rememberLaunchEffort('codex', 'low')
      flush()
      await change()
      await settled()
      expect(octyDefaultPayer(SHARED)).toBeUndefined()
      expect(pinnedSubtasksModel(SHARED)).toBeNull()
      expect(launchSelectionMemory()).toEqual({ remember: true, last: {}, efforts: {} })
    })
  }

  test('signing in again as the same account keeps them', async () => {
    addPromptTemplate({ title: 'Alice', prompt: 'Private to Alice' })
    resetAccountStorageForTests()
    signIn(ALICE)
    await settled()
    expect(promptTemplates().map(({ title }) => title)).toEqual(['Alice'])
  })
})
