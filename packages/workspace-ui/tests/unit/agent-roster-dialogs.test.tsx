// The Agents page's dialogs while something is still in flight: a save, archive or create that
// answers late touches only the dialog it came from, the Profile picker names what the Agent really
// runs with, and a card never keeps what a refresh replaced.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { DEVICE_LEAD_PROFILE_PIN, type AgentSummary } from '@adea-ai/types'
import type { ApiAgentModelProfile } from '@adea-ai/api-client'

GlobalRegistrator.register()

const { createSignal } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { AgentRoster } = await import('../../src/agent-roster')
const { promisesSettled, until } = await import('./until')

type RosterProps = Parameters<typeof AgentRoster>[0]

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const agentNamed = (name: string, patch: Partial<AgentSummary> = {}): AgentSummary => ({
  createdAt: '2026-12-14T00:00:00.000Z',
  id: `agent-${name.toLowerCase()}`,
  isWorkspaceLead: false,
  lifecycleState: 'active',
  name,
  presentationMetadata: {},
  profile: {
    id: DEVICE_LEAD_PROFILE_PIN.profileId,
    state: 'available',
    version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
    revision: 1,
  },
  revision: 1,
  updatedAt: '2026-12-14T00:00:00.000Z',
  workspaceId: 'workspace-1',
  ...patch,
})
const ada = agentNamed('Ada')
const ben = agentNamed('Ben')

const fast: ApiAgentModelProfile = {
  id: 'mp_1',
  name: 'Fast',
  connectionRef: 'conn_1',
  providerModel: 'model-a',
  thinkingLevel: null,
  revision: 1,
  agentCount: 1,
  updatedAt: '2026-12-22T00:00:00.000Z',
}

const noop = async () => undefined
const refuse = async () => {
  throw new Error('not used')
}
const profilesOf = (list: () => Promise<readonly ApiAgentModelProfile[]>) => ({
  list,
  models: async () => [],
  create: refuse,
  update: refuse,
  remove: refuse,
})

/** A call that answers when the test says so. */
function held() {
  let asked = 0
  let resolve!: () => void
  let reject!: (error: Error) => void
  const answer = new Promise<void>((done, fail) => {
    resolve = done
    reject = fail
  })
  return {
    call: () => {
      asked += 1
      return answer
    },
    asked: () => asked,
    resolve,
    reject,
  }
}

function mount(patch: Partial<RosterProps> = {}) {
  const [agents, setAgents] = createSignal<readonly AgentSummary[]>(patch.agents ?? [ada, ben])
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(
      () => (
        <QueryClientProvider client={queryClient}>
          <AgentRoster
            busy={false}
            onArchive={noop}
            onCreate={noop}
            onMessage={noop}
            onNewConversation={noop}
            onUpdate={noop}
            projects={[]}
            {...patch}
            agents={agents()}
          />
        </QueryClientProvider>
      ),
      root
    )
  )
  mounted.push(() => queryClient.clear())
  return { root, setAgents }
}

const buttons = (text: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('button')].filter(
    (candidate) =>
      candidate.textContent?.trim() === text || candidate.getAttribute('aria-label') === text
  )
const button = (text: string) => buttons(text)[0]
const dialogTitled = (title: string) =>
  [...document.body.querySelectorAll<HTMLElement>('[role="dialog"]')].find((dialog) =>
    dialog.textContent?.includes(title)
  )
const nameField = () => document.body.querySelector<HTMLInputElement>('input[name="name"]')
const picker = () => document.body.querySelector<HTMLElement>('[aria-label="Profile"]')

async function openCustomize(name: string) {
  await until(() => button(`Customize ${name}`) !== undefined, `${name}'s card`)
  button(`Customize ${name}`)!.click()
  await until(() => dialogTitled(`Customize ${name}`) !== undefined, `${name}'s dialog`)
}
async function close(title: string) {
  button('Close')!.click()
  await until(() => dialogTitled(title) === undefined, `${title} closed`)
}
const LEAD = `${DEVICE_LEAD_PROFILE_PIN.profileId}|${DEVICE_LEAD_PROFILE_PIN.profileVersion}`
/** Submits a form with `profile` picked: happy-dom drops the value of an input that turns hidden. */
const submit = (selector: string, profile = LEAD) => {
  const form = document.body.querySelector<HTMLFormElement>(selector)!
  form.querySelector<HTMLInputElement>('input[name="profile"]')!.value = profile
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
}
const CUSTOMIZE = 'form.conventional-agent-customization'

test('a save that answers late leaves the next Agent’s dialog and its edits alone', async () => {
  const save = held()
  mount({ onUpdate: save.call })
  await openCustomize('Ada')
  submit(CUSTOMIZE)
  await close('Customize Ada')
  await openCustomize('Ben')
  nameField()!.value = 'Benjamin'
  expect(save.asked()).toBe(1)
  save.resolve()
  await promisesSettled()
  expect(dialogTitled('Customize Ben')).toBeDefined()
  expect(nameField()!.value).toBe('Benjamin')
})

test('a save that fails late names its own Agent, not the one now open', async () => {
  const save = held()
  mount({ onUpdate: save.call })
  await openCustomize('Ada')
  submit(CUSTOMIZE)
  await close('Customize Ada')
  await openCustomize('Ben')
  expect(save.asked()).toBe(1)
  save.reject(new Error('503'))
  await until(() => recordedTitles().length > 0, 'the failure')
  expect(recordedTitles()).toEqual(['Ada wasn’t saved. Open it and try again.'])
  expect(dialogTitled('Customize Ben')).toBeDefined()
})

test('a create that answers late leaves a reopened New agent form alone', async () => {
  const create = held()
  mount({ onCreate: create.call })
  await until(() => button('New Agent') !== undefined, 'the page')
  button('New Agent')!.click()
  await until(() => nameField() !== null, 'the form')
  nameField()!.value = 'First'
  submit('#agent-create-form')
  button('Cancel')!.click()
  await until(() => nameField() === null, 'closed')
  button('New Agent')!.click()
  await until(() => nameField() !== null, 'the form again')
  nameField()!.value = 'Second'
  expect(create.asked()).toBe(1)
  create.resolve()
  await promisesSettled()
  expect(nameField()?.value).toBe('Second')
})

test('Save changes does not drop what is still unsaved in a section', async () => {
  let updates = 0
  const memory: { memory: []; proposals: [] } = { memory: [], proposals: [] }
  mount({
    agents: [agentNamed('Ada', { keepsMemory: true })],
    memory: {
      list: async () => memory,
      save: async () => memory,
      forget: refuse,
      edit: refuse,
      review: refuse,
      reset: refuse,
    },
    onUpdate: async () => void updates++,
  })
  await openCustomize('Ada')
  await until(() => button('Remember something')?.disabled === false, 'memory')
  button('Remember something')!.click()
  await until(() => button('Remember') !== undefined, 'the draft')
  const draft = button('Remember')!
    .closest('section')!
    .querySelector<HTMLTextAreaElement>('textarea:not([aria-hidden])')!
  draft.value = 'Prefers tea'
  draft.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
  submit(CUSTOMIZE)
  await promisesSettled()
  expect(recordedTitles()).toEqual(['Save or discard your changes in Memory first.'])
  expect(updates).toBe(0)
  expect(draft.isConnected && draft.value).toBe('Prefers tea')
  button('Remember')!.click()
  await until(() => button('Remember') === undefined, 'saved')
  submit(CUSTOMIZE)
  await until(() => updates === 1, 'the Agent saved')
})

test('a named profile saved after its dialog closed leaves the next dialog open', async () => {
  const saving = held()
  const mine = agentNamed('Ada', { modelProfileId: fast.id })
  mount({
    agents: [mine],
    modelProfiles: {
      ...profilesOf(async () => [fast]),
      update: async () => {
        await saving.call()
        return [fast]
      },
      models: async () => [
        {
          choice: { connectionRef: 'conn_1', providerModel: 'model-a' },
          provider: 'Test',
        } as never,
      ],
    },
  })
  await openCustomize('Ada')
  await until(() => button('Edit profile') !== undefined, 'the profile')
  button('Edit profile')!.click()
  await until(() => button('Save profile')?.disabled === false, 'its dialog')
  button('Save profile')!.click()
  await until(() => saving.asked() === 1, 'saving')
  button('Cancel')!.click()
  await until(() => button('Save profile') === undefined, 'closed')
  button('New profile')!.click()
  await until(() => button('Create profile') !== undefined, 'the next dialog')
  saving.resolve()
  await promisesSettled()
  expect(button('Create profile')).toBeDefined()
})

test('an Agent with its own pin is not shown running with a named profile', async () => {
  const sent: unknown[] = []
  const pinned = agentNamed('Ada', {
    profile: { id: 'prf_other', state: 'unavailable', version: 'pfv_1', revision: 0 },
  })
  mount({
    agents: [pinned],
    modelProfiles: profilesOf(async () => [fast]),
    onUpdate: async (_agent, input) => void sent.push(input),
  })
  // The first opening reads the list, so the second one seeds the picker with it.
  await openCustomize('Ada')
  await until(() => button('New profile') !== undefined, 'the picker')
  await promisesSettled()
  await close('Customize Ada')
  await openCustomize('Ada')
  expect(picker()!.textContent).toContain('Current profile')
  submit(CUSTOMIZE, 'prf_other|pfv_1')
  await until(() => sent.length === 1, 'saved')
  expect(sent[0]).toMatchObject({
    profileId: 'prf_other',
    profileVersion: 'pfv_1',
    modelProfileId: null,
  })
})

test('a card follows a refresh that leaves updatedAt alone', async () => {
  // Deleting a named profile clears it from its Agents without touching their updatedAt.
  let profiles: readonly ApiAgentModelProfile[] = [fast]
  const view = mount({
    agents: [agentNamed('Ada', { modelProfileId: fast.id })],
    modelProfiles: profilesOf(async () => profiles),
  })
  await openCustomize('Ada')
  await until(() => picker()?.textContent?.includes('Fast') === true, 'the named profile')
  await close('Customize Ada')
  profiles = []
  view.setAgents([ada])
  await promisesSettled()
  await openCustomize('Ada')
  await promisesSettled()
  expect(picker()!.textContent).toContain('Octy')
  expect(document.body.textContent).not.toContain('no longer available')
})

test('a retry of one topic reuses its request, and another topic gets its own', async () => {
  const asked: { requestId: string; title: string }[] = []
  mount({
    agents: [ada],
    onNewConversation: async (_agentId, topic) => {
      asked.push(topic)
      throw new Error('answer lost')
    },
  })
  const start = async (title: string) => {
    const count = asked.length
    const field = document.body.querySelector<HTMLInputElement>('input[name="topic"]')!
    field.value = title
    field.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await until(() => asked.length === count + 1, title)
    await until(() => button('Start')?.disabled === false, 'answered')
  }
  await until(() => button('New conversation with Ada') !== undefined, 'the card')
  button('New conversation with Ada')!.click()
  await until(() => button('Start') !== undefined, 'the topic form')
  await start('Budget')
  await start('Budget')
  await start('Hiring')
  expect(asked[1]!.requestId).toBe(asked[0]!.requestId)
  expect(asked[2]!.requestId).not.toBe(asked[0]!.requestId)
})

test('the keyboard follows a card into its topic field, and back when it is cancelled', async () => {
  mount()
  const open = () => button('New conversation with Ada')
  open()!.click()
  await promisesSettled()
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Topic for Ada')
  button('Cancel')!.click()
  await promisesSettled()
  expect(document.activeElement).toBe(open()!)
})

test('a topic of only spaces is asked for again', async () => {
  let started = 0
  mount({ agents: [ada], onNewConversation: async () => void started++ })
  await until(() => button('New conversation with Ada') !== undefined, 'the card')
  button('New conversation with Ada')!.click()
  await until(() => button('Start') !== undefined, 'the topic form')
  const field = document.body.querySelector<HTMLInputElement>('input[name="topic"]')!
  field.value = '   '
  field.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await promisesSettled()
  expect(field.validity.valueMissing).toBe(true)
  expect(started).toBe(0)
})

test('a create retried after a lost answer keeps its key, and a changed one gets its own', async () => {
  const keys: (string | undefined)[] = []
  let lose = true
  mount({
    onCreate: async (input) => {
      keys.push(input.idempotencyKey)
      if (lose) throw new Error('answer lost')
    },
  })
  await until(() => button('New Agent') !== undefined, 'the page')
  const open = async () => {
    button('New Agent')!.click()
    await until(() => nameField() !== null, 'the form')
  }
  const create = async (name: string) => {
    const count = keys.length
    nameField()!.value = name
    submit('#agent-create-form')
    await until(() => keys.length === count + 1, name)
    await promisesSettled()
  }
  await open()
  await create('Ada')
  await create('Ada')
  await create('Ben')
  lose = false
  await create('Ben')
  await until(() => nameField() === null, 'created')
  // The same details after a success are a second Agent the person asked for.
  await open()
  await create('Ben')
  expect(keys[0]).toBeTruthy()
  expect(keys[1]).toBe(keys[0]!)
  expect(keys[2]).not.toBe(keys[0]!)
  expect(keys[3]).toBe(keys[2]!)
  expect(keys[4]).not.toBe(keys[3]!)
})

const draftAda = agentNamed('Ada', { lifecycleState: 'draft', revision: 3 })
/** Drafts whose saves move the revision on, as the server's do. */
function draftSetup(refuseEnable = 0) {
  const calls: unknown[] = []
  let refusals = refuseEnable
  const props: Partial<RosterProps> = {
    agents: [draftAda],
    onUpdate: async (agent, input) => {
      calls.push(['save', agent.revision, input.name, input.roleSummary])
      const changed = input.name !== agent.name || input.roleSummary !== (agent.roleSummary ?? null)
      return (agent.revision ?? 0) + (changed ? 1 : 0)
    },
    setup: {
      drafts: {
        create: refuse,
        enable: async (_agentId, revision) => {
          calls.push(['enable', revision])
          if (refusals-- > 0) throw new Error('503')
        },
      },
    },
  }
  return { calls, props }
}
const pressEnable = () => {
  document.body.querySelector<HTMLInputElement>('input[name="profile"]')!.value = LEAD
  button('Enable')!.click()
}

test('Enable saves what was changed on the draft first', async () => {
  const { calls, props } = draftSetup(1)
  mount(props)
  await openCustomize('Ada')
  nameField()!.value = 'Ada Two'
  document.body.querySelector<HTMLTextAreaElement>('textarea[name="roleSummary"]')!.value = 'Finds'
  pressEnable()
  await until(() => recordedTitles().length > 0, 'the refusal')
  expect(calls).toEqual([
    ['save', 3, 'Ada Two', 'Finds'],
    ['enable', 4],
  ])
  // Another try starts from what was saved, not from the revision the dialog opened.
  await until(() => button('Enable')?.disabled === false, 'Enable again')
  pressEnable()
  await until(() => dialogTitled('Customize Ada') === undefined, 'enabled')
  expect(calls.slice(2)).toEqual([
    ['save', 4, 'Ada Two', 'Finds'],
    ['enable', 4],
  ])
})

test('Enable names the draft as it was just saved', async () => {
  mount(draftSetup().props)
  await openCustomize('Ada')
  nameField()!.value = 'Ada Two'
  pressEnable()
  await until(() => recordedTitles().length > 0, 'enabled')
  expect(recordedTitles()).toEqual(['Ada Two is on'])
})

test('a draft whose changes could not be saved is not enabled', async () => {
  const { calls, props } = draftSetup()
  mount({
    ...props,
    onUpdate: async () => {
      throw new Error('503')
    },
  })
  await openCustomize('Ada')
  nameField()!.value = 'Ada Two'
  pressEnable()
  await until(() => recordedTitles().length > 0, 'the refusal')
  expect(calls).toEqual([])
  expect(nameField()!.value).toBe('Ada Two')
})

test('a save that failed halfway goes on from the steps that were saved', async () => {
  // The name was saved and the project was not: the revision the dialog opened no longer stands.
  const from: unknown[] = []
  mount({
    agents: [ada],
    onUpdate: async (agent, input, onSaved) => {
      from.push([agent.revision, agent.name])
      onSaved?.({ ...agent, name: input.name, revision: (agent.revision ?? 0) + 1 })
      if (from.length === 1) throw new Error('503')
    },
  })
  await openCustomize('Ada')
  nameField()!.value = 'Ada Two'
  submit(CUSTOMIZE)
  await until(() => recordedTitles().length > 0, 'the failure')
  submit(CUSTOMIZE)
  await until(() => dialogTitled('Customize Ada') === undefined, 'saved')
  expect(from).toEqual([
    [1, 'Ada'],
    [2, 'Ada Two'],
  ])
})

test('Enable keeps the profile revision its save moved on, for the next try', async () => {
  const { props } = draftSetup(1)
  const from: unknown[] = []
  mount({
    ...props,
    onUpdate: async (agent, _input, onSaved) => {
      from.push(agent.profile.revision)
      if (from.length === 1) onSaved?.({ ...agent, profile: { ...agent.profile, revision: 2 } })
      return agent.revision
    },
  })
  await openCustomize('Ada')
  pressEnable()
  await until(() => recordedTitles().length > 0, 'the refusal')
  await until(() => button('Enable')?.disabled === false, 'Enable again')
  pressEnable()
  await until(() => dialogTitled('Customize Ada') === undefined, 'enabled')
  expect(from).toEqual([1, 2])
})

test('typed names and roles outlive a save, its failure and a refresh', async () => {
  // Solid writes a bound value back over typed text whenever the field's attributes change.
  const save = held()
  const [busy, setBusy] = createSignal(false)
  const props = { onUpdate: save.call, projects: [] }
  Object.defineProperty(props, 'busy', { get: busy, enumerable: true })
  const view = mount(props)
  await openCustomize('Ada')
  const role = document.body.querySelector<HTMLTextAreaElement>('textarea[name="roleSummary"]')!
  nameField()!.value = 'Ada Two'
  role.value = 'Finds sources'
  submit(CUSTOMIZE)
  setBusy(true)
  await promisesSettled()
  save.reject(new Error('503'))
  setBusy(false)
  await until(() => recordedTitles().length > 0, 'the failure')
  view.setAgents([{ ...ada }, ben])
  await promisesSettled()
  expect(nameField()!.value).toBe('Ada Two')
  expect(role.value).toBe('Finds sources')
})

test('models that could not be read are not called missing', async () => {
  mount({
    agents: [ada],
    modelProfiles: {
      ...profilesOf(async () => []),
      models: async () => {
        throw new Error('offline')
      },
    },
  })
  await openCustomize('Ada')
  await until(() => button('New profile') !== undefined, 'the picker')
  button('New profile')!.click()
  await until(() => recordedTitles().length > 0, 'the failure')
  await promisesSettled()
  expect(document.body.textContent).toContain('Couldn’t load models')
  expect(document.body.textContent).not.toContain('No models on your machine')
})

test('an image this device refuses to keep is reported', async () => {
  const { setAgentAvatar } = await import('../../src/agent-avatars')
  const PHOTO = 'data:image/webp;base64,UklGRg=='
  setAgentAvatar('agent-ada', PHOTO)
  setAgentAvatar('agent-ben', PHOTO)
  mount()
  await openCustomize('Ada')
  await until(() => button('Remove') !== undefined, 'the image')
  button('Remove')!.click()
  await promisesSettled()
  const kept = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: () => null,
      removeItem: () => undefined,
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
    },
  })
  try {
    submit(CUSTOMIZE)
    await until(() => recordedTitles().length > 0, 'the refusal')
  } finally {
    Object.defineProperty(globalThis, 'localStorage', kept)
    setAgentAvatar('agent-ada', '')
    setAgentAvatar('agent-ben', '')
  }
  expect(recordedTitles()).toEqual(['Couldn’t keep the image change on this device.'])
})

test('an image changed in a save that is refused stays as it was', async () => {
  const { setAgentAvatar, uploadedAgentAvatar } = await import('../../src/agent-avatars')
  const PHOTO = 'data:image/webp;base64,UklGRg=='
  setAgentAvatar('agent-ada', PHOTO)
  let refused = true
  mount({
    onUpdate: async () => {
      if (refused) throw Object.assign(new Error('conflict'), { code: 'version_conflict' })
    },
  })
  try {
    await openCustomize('Ada')
    await until(() => button('Remove') !== undefined, 'the image')
    button('Remove')!.click()
    await until(() => button('Remove') === undefined, 'removed in the form')
    submit(CUSTOMIZE)
    await until(() => recordedTitles().length > 0, 'the refusal')
    expect(uploadedAgentAvatar('agent-ada')).toBe(PHOTO)
    // The form still holds the change, so the next try keeps it with the rest.
    refused = false
    submit(CUSTOMIZE)
    await until(() => dialogTitled('Customize Ada') === undefined, 'saved')
    await until(() => uploadedAgentAvatar('agent-ada') === '', 'the image removed')
  } finally {
    setAgentAvatar('agent-ada', '')
  }
})

test('a name of only spaces is asked for again, not sent', async () => {
  const sent: string[] = []
  mount({
    agents: [draftAda],
    ...draftSetup().props,
    onCreate: async (input) => void sent.push(`create ${input.name}`),
    onUpdate: async (_agent, input) => void sent.push(`save ${input.name}`),
  })
  await until(() => button('New Agent') !== undefined, 'the page')
  button('New Agent')!.click()
  await until(() => nameField() !== null, 'the form')
  nameField()!.value = '   '
  submit('#agent-create-form')
  await promisesSettled()
  // Emptied, so the browser's own required check says what is missing.
  expect(nameField()!.validity.valueMissing).toBe(true)
  button('Cancel')!.click()
  await until(() => nameField() === null, 'closed')
  await openCustomize('Ada')
  nameField()!.value = '   '
  submit(CUSTOMIZE)
  await promisesSettled()
  expect(nameField()!.validity.valueMissing).toBe(true)
  nameField()!.value = '   '
  pressEnable()
  await promisesSettled()
  expect(sent).toEqual([])
  expect(recordedTitles()).toEqual([])
})

test('the workspace lead is not offered an archive it always refuses', async () => {
  mount({ agents: [agentNamed('Octy', { isWorkspaceLead: true }), ada] })
  await openCustomize('Octy')
  expect(button('Save changes')).toBeDefined()
  expect(button('Archive Agent')).toBeUndefined()
  await close('Customize Octy')
  await openCustomize('Ada')
  expect(button('Archive Agent')).toBeDefined()
})

test('a named profile changed elsewhere can be opened again and saved', async () => {
  let kept = fast
  const revisions: number[] = []
  mount({
    agents: [agentNamed('Ada', { modelProfileId: fast.id })],
    modelProfiles: {
      ...profilesOf(async () => [kept]),
      update: async (_id, input) => {
        revisions.push(input.expectedRevision)
        if (input.expectedRevision !== kept.revision)
          throw Object.assign(new Error('409'), { code: 'AGENT_MODEL_PROFILE_CONFLICT' })
        return [kept]
      },
      models: async () => [
        {
          choice: { connectionRef: 'conn_1', providerModel: 'model-a' },
          provider: 'Test',
        } as never,
      ],
    },
  })
  await openCustomize('Ada')
  const edit = async () => {
    await until(() => button('Edit profile') !== undefined, 'the profile')
    button('Edit profile')!.click()
    await until(() => button('Save profile')?.disabled === false, 'its dialog')
    button('Save profile')!.click()
  }
  // Another window saves the profile first.
  await until(() => button('Edit profile') !== undefined, 'the profile')
  kept = { ...fast, name: 'Faster', revision: 2 }
  await edit()
  await until(() => recordedTitles().includes('This profile changed. Open it again.'), 'refused')
  button('Cancel')!.click()
  await until(() => button('Save profile') === undefined, 'closed')
  await edit()
  await until(() => button('Save profile') === undefined, 'saved')
  expect(revisions).toEqual([1, 2])
})
