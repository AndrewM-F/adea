// The Roam MCP server, instruction and prompt views over a fake connection: a program starts only
// after its exact command was approved, an abandoned sign-in is ended, and a stale edit is kept.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
// The sign-in page is a real link; the test page must not follow it.
document.addEventListener('click', (event) => {
  if (event.target instanceof HTMLAnchorElement) event.preventDefault()
})

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { commandText, mcpErrorCopy, sameTransport, serverAbout, serverState } =
  await import('../../src/roam/mcp-model')
const { RoamMcpSettings } = await import('../../src/roam/mcp-settings')
const { McpServerDialog } = await import('../../src/roam/mcp-server-dialog')
const { Toaster, toast } = await import('@adea-ai/ui/components/ui/toast')
const { McpSignInDialog } = await import('../../src/roam/mcp-sign-in-dialog')
const { RoamPromptsSettings } = await import('../../src/roam/prompts-settings')
const { InstructionsDialog } = await import('../../src/roam/instructions-dialog')
const { RoamEffectivePromptPanel } = await import('../../src/roam/effective-prompt-panel')
const { ROAM_SIDE_VIEWS } = await import('../../src/roam/areas')
const { WorkspaceSettingsSectionBody } = await import('../../src/workspace-settings-panels')
const { sectionTitle } = await import('../../src/roam/prompts-model')

const disposers: Array<() => void> = []
const settle = async () => {
  for (let turn = 0; turn < 5; turn++) {
    flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}
const unmount = () => {
  for (const dispose of disposers.splice(0)) dispose()
}
afterEach(async () => {
  unmount()
  toast.clear()
  await settle()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

type Handlers = { onEvent(event: unknown): void; onEnd?(error?: unknown): void }
function connection(
  calls: Record<string, (input: never) => unknown> = {},
  events: Record<string, unknown> = {}
) {
  const sent: Array<readonly [string, unknown]> = []
  const watches: Array<{ op: string; handlers: Handlers; stopped: boolean }> = []
  const roam = {
    async call(op: string, input: never) {
      sent.push([op, input])
      return calls[op]?.(input) ?? null
    },
    watch(op: string, _input: unknown, handlers: Handlers) {
      const one = { op, handlers, stopped: false }
      watches.push(one)
      if (op in events) handlers.onEvent(events[op])
      return () => void (one.stopped = true)
    },
  }
  return { roam: roam as never, sent, watches }
}
async function mount(view: () => unknown) {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(view as never, host))
  await settle()
}
const button = (name: string) =>
  [...document.querySelectorAll('button')].find(
    (one) => (one.getAttribute('aria-label') ?? one.textContent)?.trim() === name
  )
const press = async (name: string) => {
  const found = button(name)
  if (!found) throw new Error(`No button "${name}"`)
  found.click()
  await settle()
}
const type = async (label: string, text: string) => {
  const id = [...document.querySelectorAll('label')]
    .find((one) => one.textContent?.trim() === label)
    ?.getAttribute('for')
  const input = document.getElementById(id ?? '') as HTMLInputElement | null
  if (!input) throw new Error(`No field "${label}"`)
  input.value = text
  input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  await settle()
}
const page = () => document.body.textContent ?? ''
const toastTitles = () =>
  [...document.querySelectorAll('li[data-opened] [data-slot="toast-title"]')].map(
    (one) => one.textContent
  )

/** The fields that are marked wrong, by their placeholders. */
const wrong = () =>
  [...document.querySelectorAll('[aria-invalid="true"]')].map((one) =>
    one.getAttribute('placeholder')
  )

const HTTP = { kind: 'http', url: 'https://records.test/mcp' } as const
const PROGRAM = { kind: 'stdio', command: 'npx', args: ['records', 'my file'] } as const
const CONNECTED = {
  status: 'connected',
  problem: null,
  tools: [{ name: 'lookup', title: 'Look up', description: 'Reads a record' }],
  alias: '',
  transport: HTTP,
  signedIn: null,
  managed: false,
} as const
const SERVER = {
  server: 'm1',
  name: 'Records',
  from: null,
  enabled: true,
  configFile: false,
  blocked: false,
  connection: CONNECTED,
  can: { configure: true, reconnect: true, signIn: true },
} as const

describe('MCP copy', () => {
  test('a command is one line that cannot hide where a word ends', () => {
    expect(commandText('npx', ['-y', 'a b', 'x"y'])).toBe('npx -y "a b" "x\\"y"')
  })
  test('the state says why, and an unknown reason gets no guess', () => {
    const failed = (code: string, params: unknown[] = []) =>
      serverState({
        ...SERVER,
        connection: { ...CONNECTED, status: 'failed', problem: { code, params } },
      }).detail
    expect(failed('httpStatus', [503])).toContain('503')
    expect(failed('something_new')).toBe('The server can’t be used now.')
    expect(serverState({ ...SERVER, enabled: false, connection: null }).label).toBe('Off')
    expect(mcpErrorCopy(new RoamError('invalid', 'address_credentials'))).toContain('password')
  })
  test('transports compare by what they reach', () => {
    expect(sameTransport(PROGRAM, { ...PROGRAM, args: [...PROGRAM.args] })).toBe(true)
    expect(sameTransport(PROGRAM, { ...PROGRAM, args: ['records my file'] })).toBe(false)
    expect(sameTransport(HTTP, PROGRAM)).toBe(false)
    expect(serverAbout({ ...SERVER, from: 'w0' }).replaceAll('\u200B', '')).toBe(
      `Set outside this workspace. ${HTTP.url}`
    )
  })
})

describe('MCP servers', () => {
  test('one set outside is turned off here, not edited or removed', async () => {
    const outside = {
      ...SERVER,
      from: 'w0',
      can: { configure: false, reconnect: true, signIn: false },
    }
    const { roam, sent } = connection({}, { 'mcp.watch': { servers: [outside] } })
    await mount(() => <RoamMcpSettings roam={roam} />)
    document.querySelector<HTMLElement>('[aria-label="Use Records in this workspace"]')!.click()
    await settle()
    expect(sent).toEqual([['mcp.setEnabled', { server: 'm1', enabled: false }]])
  })
  test('one set here has no switch, and its tools can be read', async () => {
    const { roam } = connection({}, { 'mcp.watch': { servers: [SERVER] } })
    await mount(() => <RoamMcpSettings roam={roam} />)
    expect(document.querySelector('[aria-label="Use Records in this workspace"]')).toBeNull()
    await press('Show 1 tool of Records')
    expect(page()).toContain('Reads a record')
    expect(page()).toContain('Remove the server to keep agents')
    expect(page()).not.toContain('Turn the server off')
  })
  test('a lost watch drops the list and offers another try', async () => {
    const { roam, watches } = connection({}, { 'mcp.watch': { servers: [SERVER] } })
    await mount(() => <RoamMcpSettings roam={roam} />)
    watches[0]!.handlers.onEnd?.(new RoamError('forbidden'))
    await settle()
    expect(page()).not.toContain('Records')
    await press('Try again')
    expect(watches).toHaveLength(2)
    expect(page()).toContain('Records')
  })
})

test('a removed server leaves the keyboard in the list', async () => {
  const { roam, watches } = connection({}, { 'mcp.watch': { servers: [SERVER] } })
  await mount(() => <RoamMcpSettings roam={roam} />)
  document.querySelector<HTMLElement>('[data-roam-mcp] button')!.focus()
  watches[0]!.handlers.onEvent({ servers: [] })
  await settle()
  expect(document.activeElement).not.toBe(document.body)
})

describe('adding a server', () => {
  test('an address needs no approval', async () => {
    const { roam, sent } = connection()
    await mount(() => <McpServerDialog roam={roam} onClose={() => {}} />)
    await type('Name', 'Records')
    await type('Address', HTTP.url)
    await press('Add')
    expect(sent).toEqual([['mcp.add', { name: 'Records', transport: HTTP }]])
  })
  test('what is wrong is said at its own field, and goes when that changes', async () => {
    const { roam, sent } = connection()
    await mount(() => <McpServerDialog roam={roam} onClose={() => {}} />)
    await type('Address', 'records')
    await press('Add')
    expect(wrong()).toEqual(['Records'])
    await type('Name', 'Records')
    await press('Add')
    expect(wrong()).toEqual(['https://example.com/mcp'])
    await type('Connects through', 'stdio')
    expect(wrong()).toEqual([])
    expect(page()).not.toContain('Type a web address')
    await press('Add')
    expect(wrong()).toEqual(['npx'])
    await type('Program', 'npx')
    expect(wrong()).toEqual([])
    expect(sent).toEqual([])
  })
  test('a program is only sent after its exact command was allowed', async () => {
    const { roam, sent } = connection()
    let closed = 0
    await mount(() => <McpServerDialog roam={roam} onClose={() => closed++} />)
    await type('Name', 'Local')
    await type('Connects through', 'stdio')
    await type('Program', 'npx')
    await type('Arguments', 'records\nmy file\n')
    await press('Add')
    expect(sent).toEqual([])
    expect(document.querySelector('[data-roam-mcp-command]')?.textContent).toContain(
      'npx records "my file"'
    )
    await press('Back')
    expect(sent).toEqual([])
    await press('Add')
    await press('Allow and start')
    expect(sent).toEqual([['mcp.add', { name: 'Local', transport: PROGRAM, allowProgram: true }]])
    expect(closed).toBe(1)
  })
  test('a new prefix alone sends no program and asks for no approval', async () => {
    const { roam, sent } = connection()
    const server = { server: 'm1', name: 'Local', alias: '', transport: PROGRAM }
    await mount(() => <McpServerDialog roam={roam} server={server} onClose={() => {}} />)
    await type('Tool name prefix', 'books')
    await press('Save')
    expect(sent).toEqual([['mcp.configure', { server: 'm1', alias: 'books' }]])
  })
  test('a changed program is approved again', async () => {
    const { roam, sent } = connection()
    const server = { server: 'm1', name: 'Local', alias: '', transport: PROGRAM }
    await mount(() => <McpServerDialog roam={roam} server={server} onClose={() => {}} />)
    await type('Program', 'other')
    await press('Save')
    expect(sent).toEqual([])
    await press('Allow and start')
    expect(sent).toEqual([
      [
        'mcp.configure',
        { server: 'm1', transport: { ...PROGRAM, command: 'other' }, allowProgram: true },
      ],
    ])
  })
})

const signInStep = (more: object = {}) => ({
  state: 'working',
  attempt: 'a1',
  url: 'https://records.test/authorize',
  prompt: null,
  ...more,
})
const openSignIn = async (roam: never, onClose = () => {}) =>
  mount(() => <McpSignInDialog roam={roam} server="m1" name="Records" onClose={onClose} />)

describe('signing in', () => {
  test('closing it ends the attempt in Roam too', async () => {
    const { roam, sent, watches } = connection({}, { 'mcp.signIn': signInStep() })
    await openSignIn(roam)
    expect(document.querySelector('a')?.getAttribute('href')).toBe('https://records.test/authorize')
    unmount()
    await settle()
    expect(sent).toEqual([['mcp.cancelSignIn', { attempt: 'a1' }]])
    expect(watches[0]!.stopped).toBe(true)
  })
  test('closing it before Roam answered ends the attempt as soon as it does', async () => {
    const { roam, sent, watches } = connection()
    await openSignIn(roam)
    unmount()
    await settle()
    expect(sent).toEqual([])
    if (!watches[0]!.stopped) watches[0]!.handlers.onEvent(signInStep())
    await settle()
    expect(sent).toEqual([['mcp.cancelSignIn', { attempt: 'a1' }]])
    expect(watches[0]!.stopped).toBe(true)
  })
  test('a finished one is not cancelled', async () => {
    const { roam, sent, watches } = connection({}, { 'mcp.signIn': signInStep() })
    let closed = 0
    await openSignIn(roam, () => closed++)
    watches[0]!.handlers.onEvent({ state: 'signed_in' })
    unmount()
    await settle()
    expect(closed).toBe(1)
    expect(sent).toEqual([])
  })
  test('a pasted code answers the question that is open', async () => {
    const asked = signInStep({ prompt: { prompt: 'q1', type: 'manual_code' } })
    const { roam, sent } = connection({}, { 'mcp.signIn': asked })
    await openSignIn(roam)
    expect(document.querySelector('form')).toBeNull()
    document
      .querySelector<HTMLElement>('a')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await settle()
    await type('Code or address', ' abc ')
    await press('Send code')
    expect(sent).toEqual([['mcp.answerSignIn', { prompt: 'q1', value: 'abc' }]])
  })
  test('a failed one says so and can start again', async () => {
    const { roam, watches } = connection()
    await mount(() => <Toaster />)
    await openSignIn(roam)
    watches[0]!.handlers.onEnd?.(new RoamError('refused', 'sign_in_address'))
    await settle()
    expect(toastTitles().join()).toContain('isn’t secure')
    await press('Try again')
    expect(watches).toHaveLength(2)
  })
  test('a page that is not a web address is not offered, and ends the attempt', async () => {
    const { roam, sent, watches } = connection()
    await mount(() => <Toaster />)
    await openSignIn(roam)
    watches[0]!.handlers.onEvent(signInStep({ url: 'app-link:open' }))
    await settle()
    expect(document.querySelector('a')).toBeNull()
    expect(toastTitles().join()).toContain('isn’t secure')
    expect(sent).toEqual([['mcp.cancelSignIn', { attempt: 'a1' }]])
    expect(watches[0]!.stopped).toBe(true)
  })
})

describe('instructions and files', () => {
  const PROMPTS = {
    instructions: [
      {
        instructions: 'i0',
        name: 'House',
        from: 'w0',
        enabled: true,
        text: 'Be kind.',
        canEdit: false,
      },
      {
        instructions: 'i1',
        name: 'Code',
        from: null,
        enabled: true,
        text: 'Use tabs.',
        canEdit: true,
      },
    ],
    files: {
      agentsFiles: {
        from: null,
        override: true,
        switches: { serverGlobal: false, machineGlobal: true, workingFolder: true },
      },
      skills: { from: 'w0', override: false, switches: { user: true, project: false } },
      templates: null,
    },
  }

  test('keeps the order the agents get and changes only what is set here', async () => {
    const { roam, sent, watches } = connection({}, { 'prompts.watch': PROMPTS })
    await mount(() => <RoamPromptsSettings roam={roam} />)
    const rows = [...document.querySelectorAll('[data-roam-instructions]')]
    expect(rows.map((row) => row.getAttribute('data-roam-instructions'))).toEqual(['i0', 'i1'])
    expect(button('Edit Code')).toBeDefined()
    expect(button('Remove House')).toBeUndefined()
    expect(button('Reset AGENTS.md')).toBeDefined()
    expect(button('Reset Skills')).toBeUndefined()
    document.querySelector<HTMLElement>('[aria-label="Use House in this workspace"]')!.click()
    await settle()
    document.querySelector<HTMLElement>('[aria-label="Project skills"]')!.click()
    await settle()
    expect(sent).toEqual([
      ['prompts.setEnabled', { instructions: 'i0', enabled: false }],
      ['prompts.setFiles', { files: 'skills', switches: { project: true } }],
    ])
    button('Remove Code')!.focus()
    watches[0]!.handlers.onEvent({ ...PROMPTS, instructions: PROMPTS.instructions.slice(0, 1) })
    await settle()
    expect(button('Remove Code')).toBeUndefined()
    expect(document.activeElement).not.toBe(document.body)
  })
  test('a save someone else overtook keeps the text and says so', async () => {
    const { roam, sent } = connection({
      'prompts.setInstructions': () => {
        throw new RoamError('conflict')
      },
    })
    let closed = 0
    const mine = { instructions: 'i1', name: 'Code', text: 'Use tabs.', canEdit: true }
    await mount(() => (
      <InstructionsDialog roam={roam} instructions={mine} onClose={() => closed++} />
    ))
    await type('Instructions', 'Use spaces.')
    await press('Save')
    expect(sent).toEqual([
      ['prompts.setInstructions', { instructions: 'i1', text: 'Use spaces.', was: 'Use tabs.' }],
    ])
    expect(closed).toBe(0)
    expect(page()).toContain('changed this text meanwhile')
    expect(document.querySelector('textarea')?.value).toBe('Use spaces.')
  })
})

describe('the prompt of a chat', () => {
  test('is the one of the conversation shown, and shows each part', async () => {
    const { roam, sent } = connection({
      'prompts.effective': () => ({
        conversation: 'c',
        text: '',
        sections: [
          { key: 'workspace_instructions', text: 'Be kind.' },
          { key: '/home/me/AGENTS.md', text: 'Use tabs.' },
        ],
        tools: ['read', 'bash'],
        changes: 0,
      }),
    })
    await mount(() => <RoamEffectivePromptPanel roam={roam} session="s1" conversation="c1" />)
    expect(sent).toEqual([['prompts.effective', { session: 's1', conversation: 'c1' }]])
    expect(page()).toContain('Be kind.')
    expect(page()).toContain('/home/me/AGENTS.md')
    expect(page()).toContain('Tools (2)')
  })
  test('has none before the first answer', async () => {
    const { roam } = connection()
    await mount(() => <RoamEffectivePromptPanel roam={roam} session="s1" />)
    expect(page()).toContain('no prompt before its first answer')
  })
  test('names a section by its words and a file by its path', () => {
    expect(sectionTitle('workspace_instructions')).toBe('Workspace instructions')
    expect(sectionTitle('/a/AGENTS.md')).toBe('/a/AGENTS.md')
  })
})

const settings = (on: boolean) => {
  const { roam } = connection({}, { 'mcp.watch': { servers: [SERVER] } })
  // The other panes of the page only wait for their own data.
  const client = new Proxy(
    {},
    {
      get: (_, key) =>
        // Not a promise itself.
        typeof key === 'string' && key !== 'then' ? () => new Promise(() => {}) : undefined,
    }
  )
  const workspace = { id: 'w1', name: 'Work' }
  const view = () => (
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceSettingsSectionBody
        client={client as never}
        open
        section="overrides"
        hosted={false}
        services={(on ? { roam } : {}) as never}
        workspace={workspace as never}
      />
    </QueryClientProvider>
  )
  return view
}
const shown = async () => {
  for (let turn = 0; turn < 40 && !page().includes('Records'); turn++) {
    flush()
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return page().includes('Records')
}

describe('where the views are', () => {
  test("a workspace's settings have the tools and instructions of Roam", async () => {
    await mount(settings(true))
    expect(await shown()).toBe(true)
    expect(page()).toContain('Add instructions')
  })
  test('nothing of Roam is shown while it is off', async () => {
    await mount(settings(false))
    expect(await shown()).toBe(false)
    expect(page()).not.toContain('Instructions')
  })
  test('the prompt opens beside a chat', () => {
    expect(ROAM_SIDE_VIEWS.map(({ title }) => title)).toContain('Prompt')
  })
})

const invalid = (label: string) => {
  const field = [...document.querySelectorAll('label')].find(
    (each) => each.textContent?.trim() === label
  )
  return document.getElementById(field!.htmlFor)!.getAttribute('aria-invalid') === 'true'
}

test('a missing name is said at the name, not at another field', async () => {
  const { roam, sent } = connection()
  await mount(() => <McpServerDialog roam={roam} onClose={() => {}} />)
  document.querySelector('form')!.requestSubmit()
  await settle()
  expect(document.body.textContent).toContain('Give the server a name.')
  expect([invalid('Name'), invalid('Address')]).toEqual([true, false])
  unmount()
  await settle()
  document.body.innerHTML = ''
  await mount(() => <InstructionsDialog roam={roam} onClose={() => {}} />)
  document.querySelector('form')!.requestSubmit()
  await settle()
  expect(document.body.textContent).toContain('Give the instructions a name.')
  expect([invalid('Name'), invalid('Instructions')]).toEqual([true, false])
  expect(sent).toEqual([])
})
