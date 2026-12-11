import { describe, expect, test } from 'bun:test'

import { AppDefinitionError, defineApp, fullWidth, type AppDefinition } from '../../src/define'
import { AppHostError, createAppHost, fetchFromSidecar } from '../../src/host'
import {
  findApp,
  registerApps,
  registeredAppsSnapshot,
  resetAppRegistryForTests,
  unregisterApp,
} from '../../src/registry'
import {
  coerceSetting,
  resolveSettings,
  settingDefaults,
  type AppSettingField,
} from '../../src/settings'
import {
  APP_SDK_MAJOR,
  AppModuleError,
  attachAppStylesheet,
  detachAppStylesheet,
  loadAppModule,
  SHARED_MODULE_SPECIFIERS,
} from '../../src/shared-modules'
import { appSecretEnvName, readAppSecret, sidecarContext } from '../../src/sidecar'

const Icon = () => null
const importing = (module: unknown) => async () => module
const main = async () => () => null

function app(overrides: Partial<AppDefinition> = {}): AppDefinition {
  return defineApp({
    id: 'notes',
    name: 'Notes',
    description: 'Quick notes.',
    icon: Icon,
    surface: 'dev',
    layout: fullWidth,
    main,
    ...overrides,
  })
}

describe('defineApp', () => {
  test('accepts short built-in ids and reverse-DNS installed ids', () => {
    expect(app().id).toBe('notes')
    expect(app({ id: 'dev.example.notes' }).id).toBe('dev.example.notes')
  })

  test('refuses definitions the shell could not draw', () => {
    expect(() => app({ id: 'Bad Id' })).toThrow(AppDefinitionError)
    expect(() => app({ main: undefined })).toThrow('needs main')
    expect(() => app({ sidebar: main })).toThrow('layout.sidebar is off')
    expect(() =>
      app({
        settings: [
          { key: 'a', label: 'A', type: 'switch', default: true },
          { key: 'a', label: 'A again', type: 'switch', default: false },
        ],
      })
    ).toThrow('duplicate setting a')
  })

  test('a mode of another app draws no region of its own', () => {
    const board = app({ id: 'board', main: undefined, modeOf: { app: 'notes', mode: 'board' } })
    expect(board.modeOf).toEqual({ app: 'notes', mode: 'board' })
    expect(Object.isFrozen(board.modeOf)).toBe(true)
    expect(() => app({ modeOf: { app: 'other', mode: 'board' } })).toThrow('no region of its own')
    expect(() => app({ main: undefined, modeOf: { app: 'notes', mode: 'board' } })).toThrow(
      'cannot be a mode of itself'
    )
    expect(() =>
      app({ id: 'board', main: undefined, modeOf: { app: 'notes', mode: ' ' } })
    ).toThrow('modeOf needs a mode')
  })

  test('kept-mounted apps need a main region, and only they open shell panels', () => {
    expect(app({ keepMounted: true, panels: ['search'] }).panels).toEqual(['search'])
    expect(() => app({ panels: ['search'] })).toThrow('panels need keepMounted')
    expect(() =>
      app({ id: 'board', main: undefined, keepMounted: true, modeOf: { app: 'n', mode: 'b' } })
    ).toThrow('keepMounted needs main')
  })

  test('freezes the definition and its layout', () => {
    const defined = app()
    expect(Object.isFrozen(defined)).toBe(true)
    expect(Object.isFrozen(defined.layout)).toBe(true)
  })
})

describe('registry', () => {
  test('keeps built-in apps first and never lets an installed app take a built-in id', () => {
    resetAppRegistryForTests()
    registerApps([app({ id: 'dev.example.notes' })], 'installed')
    registerApps([app()], 'built-in')
    expect(registeredAppsSnapshot().map((entry) => [entry.id, entry.origin])).toEqual([
      ['notes', 'built-in'],
      ['dev.example.notes', 'installed'],
    ])
    expect(() => registerApps([app()], 'installed')).toThrow('already registered')
  })

  test('an installed app update replaces it; built-in apps cannot be unregistered', () => {
    resetAppRegistryForTests()
    registerApps([app()], 'built-in')
    registerApps([app({ id: 'dev.example.notes', name: 'Old' })], 'installed')
    registerApps([app({ id: 'dev.example.notes', name: 'New' })], 'installed')
    expect(findApp('dev.example.notes')?.name).toBe('New')
    unregisterApp('notes')
    unregisterApp('dev.example.notes')
    expect(registeredAppsSnapshot().map((entry) => entry.id)).toEqual(['notes'])
  })
})

describe('settings', () => {
  const fields: AppSettingField[] = [
    { key: 'wrap', label: 'Wrap', type: 'switch', default: true },
    {
      key: 'view',
      label: 'View',
      type: 'choice',
      default: 'list',
      options: [
        { value: 'list', label: 'List' },
        { value: 'grid', label: 'Grid' },
      ],
    },
    { key: 'limit', label: 'Limit', type: 'number', default: 10, min: 1, max: 50 },
  ]

  test('defaults, then stored values that are still valid', () => {
    expect(settingDefaults(fields)).toEqual({ wrap: true, view: 'list', limit: 10 })
    expect(resolveSettings(fields, { wrap: false, view: 'table', limit: 99, gone: 1 })).toEqual({
      wrap: false,
      view: 'list',
      limit: 10,
    })
    expect(coerceSetting(fields[1]!, 'grid')).toBe('grid')
  })

  test('a secret field has no value in the settings, stored or default', () => {
    const withSecret: AppSettingField[] = [
      ...fields,
      { key: 'apiKey', label: 'API key', type: 'secret' },
    ]
    expect(settingDefaults(withSecret)).toEqual({ wrap: true, view: 'list', limit: 10 })
    expect(resolveSettings(withSecret, { apiKey: 'leaked' })).not.toHaveProperty('apiKey')
  })
})

describe('sidecar', () => {
  test('a secret arrives in one variable, whatever the key case', () => {
    expect(appSecretEnvName('apiKey')).toBe('ADEA_APP_SECRET_API_KEY')
    expect(appSecretEnvName('api_key')).toBe('ADEA_APP_SECRET_API_KEY')
    expect(appSecretEnvName('token')).toBe('ADEA_APP_SECRET_TOKEN')
    expect(readAppSecret('apiKey', { ADEA_APP_SECRET_API_KEY: 's3' })).toBe('s3')
    expect(readAppSecret('apiKey', { ADEA_APP_SECRET_API_KEY: '' })).toBeUndefined()
    expect(readAppSecret('other', {})).toBeUndefined()
  })

  test('the context is what Adea started the sidecar with', () => {
    expect(
      sidecarContext(
        {
          ADEA_APP_ID: 'dev.me.x',
          ADEA_APP_DATA_DIR: '/d',
          ADEA_APP_GRANTS: 'mcp-server,network:a.dev',
        },
        ['bun', 'main.js', '--root', '/p']
      )
    ).toEqual({
      id: 'dev.me.x',
      dataDir: '/d',
      storageFile: '/d/adea-storage.json',
      grants: ['mcp-server', 'network:a.dev'],
      root: '/p',
    })
    expect(() => sidecarContext({}, [])).toThrow('not started by Adea')
  })
})

describe('host', () => {
  test('a host built from nothing is complete and keeps settings in memory', async () => {
    const host = createAppHost({ app: { id: 'notes', name: 'Notes' } })
    expect(host.openExternal).toBeUndefined()
    expect(host.granted('project-files')).toBe(true)
    expect(host.sidecar()()).toEqual({ status: 'unavailable' })
    await expect(host.restartSidecar()).resolves.toEqual({ status: 'unavailable' })
    await expect(host.secrets.keys()).resolves.toEqual([])
    host.setSetting('wrap', false)
    expect(host.settings()).toEqual({ wrap: false })
    expect(host.mode()).toBeUndefined()
    expect(host.canOpenApp('dev')).toBe(false)
  })
})

describe('host calls', () => {
  test('the clipboard needs its permission', async () => {
    const host = createAppHost({
      app: { id: 'dev.example.x', name: 'X' },
      granted: (permission) => permission === 'clipboard-write',
    })
    await expect(host.clipboard.readText()).rejects.toBeInstanceOf(AppHostError)
    expect(host.assetUrl('a.svg')).toBeUndefined()
  })

  test('host notifications, project access and supplied clipboard require their grants', async () => {
    const calls: string[] = []
    const grants = new Set<string>()
    const project = { id: 'project', root: '/workspace', name: 'Workspace' }
    const host = createAppHost({
      app: { id: 'example.notes', name: 'Notes' },
      granted: (permission) => grants.has(permission),
      project: () => project,
      notify: (notice) => {
        calls.push(notice.title)
      },
      clipboard: {
        readText: async () => 'clipboard contents',
        writeText: async (value) => {
          calls.push(value)
        },
      },
    })
    host.notify({ title: 'Hidden' })
    expect(host.project()).toBeUndefined()
    await expect(host.clipboard.readText()).rejects.toBeInstanceOf(AppHostError)
    await expect(host.clipboard.writeText('Hidden')).rejects.toBeInstanceOf(AppHostError)
    expect(calls).toEqual([])

    grants.add('project-files')
    grants.add('notifications')
    grants.add('clipboard-read')
    grants.add('clipboard-write')
    host.notify({ title: 'Visible' })
    expect(host.project()).toEqual(project)
    expect(await host.clipboard.readText()).toBe('clipboard contents')
    await host.clipboard.writeText('Copied')
    expect(calls).toEqual(['Visible', 'Copied'])
  })

  test('sidecarFetch waits for the sidecar, then calls its port with its token', async () => {
    let state: { status: 'starting' } | { status: 'running'; info: Record<string, unknown> } = {
      status: 'starting',
    }
    setTimeout(() => (state = { status: 'running', info: { port: 4100, token: 't0k' } }), 30)
    const calls: [string, string | null][] = []
    const real = globalThis.fetch
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push([url, new Headers(init?.headers).get('authorization')])
      return new Response('ok')
    }) as typeof fetch
    try {
      const response = await fetchFromSidecar(() => state, '/status')
      expect(await response.text()).toBe('ok')
      expect(calls).toEqual([['http://127.0.0.1:4100/status', 'Bearer t0k']])
      await expect(
        fetchFromSidecar(() => ({ status: 'failed', message: 'exited' }), '/status')
      ).rejects.toThrow('sidecar failed')
      await expect(fetchFromSidecar(() => state, 'status')).rejects.toBeInstanceOf(AppHostError)
    } finally {
      globalThis.fetch = real
    }
  })
})

describe('shared modules', () => {
  test('installed apps share Solid and the SDK with the host', () => {
    expect(APP_SDK_MAJOR).toBe(1)
    expect(SHARED_MODULE_SPECIFIERS).toContain('solid-js')
    expect(SHARED_MODULE_SPECIFIERS).toContain('@adea-ai/app-sdk/host')
  })

  test('loadAppModule checks the SDK major, the default export and the id', async () => {
    const installed = app({ id: 'dev.example.notes' })
    const expected = { id: 'dev.example.notes', sdk: APP_SDK_MAJOR }
    expect((await loadAppModule('/__apps/x', expected, importing({ default: installed }))).id).toBe(
      'dev.example.notes'
    )
    await expect(
      loadAppModule('/__apps/x', { ...expected, sdk: 99 }, importing({ default: installed }))
    ).rejects.toBeInstanceOf(AppModuleError)
    await expect(loadAppModule('/__apps/x', expected, importing({}))).rejects.toBeInstanceOf(
      AppModuleError
    )
    await expect(
      loadAppModule(
        '/__apps/x',
        { ...expected, id: 'dev.example.other' },
        importing({ default: installed })
      )
    ).rejects.toBeInstanceOf(AppModuleError)
  })

  test('loadAppModule refuses an installed sidebar or a surface other than dev, with the reason', async () => {
    const expected = { id: 'dev.example.notes', sdk: APP_SDK_MAJOR }
    const sidebar = app({
      id: 'dev.example.notes',
      layout: { sidebar: true, utilities: false },
      sidebar: main,
    })
    await expect(
      loadAppModule('/__apps/x', expected, importing({ default: sidebar }))
    ).rejects.toThrow('installed apps cannot use a sidebar region yet')
    const utilities = app({
      id: 'dev.example.notes',
      layout: { sidebar: false, utilities: true },
      utilities: main,
    })
    expect(
      (await loadAppModule('/__apps/x', expected, importing({ default: utilities }))).utilities
    ).toBe(main)
    const agent = app({ id: 'dev.example.notes', surface: 'agent' })
    await expect(
      loadAppModule('/__apps/x', expected, importing({ default: agent }))
    ).rejects.toThrow('installed apps use the dev surface')
  })

  test('an installed app may keep its view mounted, but opens no shell panel', async () => {
    const expected = { id: 'dev.example.notes', sdk: APP_SDK_MAJOR }
    const kept = app({ id: 'dev.example.notes', keepMounted: true })
    expect(
      (await loadAppModule('/__apps/x', expected, importing({ default: kept }))).keepMounted
    ).toBe(true)
    const search = app({ id: 'dev.example.notes', keepMounted: true, panels: ['search'] })
    await expect(
      loadAppModule('/__apps/x', expected, importing({ default: search }))
    ).rejects.toThrow('only built-in apps open shell panels')
  })

  test("an installed mode opens only its own publisher's app", async () => {
    const expected = { id: 'dev.example.board', sdk: APP_SDK_MAJOR }
    expect(
      (await loadAppModule('/__apps/x', expected, mode('dev.example.notes'))).modeOf?.app
    ).toBe('dev.example.notes')
    await expect(loadAppModule('/__apps/x', expected, mode('agent'))).rejects.toThrow(
      'same publisher'
    )
    await expect(loadAppModule('/__apps/x', expected, mode('dev.other.notes'))).rejects.toThrow(
      'same publisher'
    )
  })
})

/** An installed board app that is a mode of `target`. */
function mode(target: string) {
  return importing({
    default: app({ id: 'dev.example.board', main: undefined, modeOf: { app: target, mode: 'b' } }),
  })
}

/** Just enough of a document for a `<head>` of links. */
function fakeDocument() {
  const links: { rel: string; href: string; attrs: Map<string, string>; remove(): void }[] = []
  const head = {
    append(link: (typeof links)[number]) {
      links.push(link)
    },
    querySelectorAll: () =>
      [...links].map((link) => ({
        getAttribute: (name: string) => link.attrs.get(name) ?? null,
        remove: () => link.remove(),
      })),
  }
  const doc = {
    head,
    createElement() {
      const link = {
        rel: '',
        href: '',
        attrs: new Map<string, string>(),
        setAttribute: (name: string, value: string) => link.attrs.set(name, value),
        remove: () => links.splice(links.indexOf(link), 1),
      }
      return link
    },
  }
  return { doc: doc as unknown as Document, links }
}

describe('installed app stylesheets', () => {
  test('one link per app: a new version replaces it, unloading removes it', () => {
    const { doc, links } = fakeDocument()
    attachAppStylesheet('dev.example.a', '/__apps/dev.example.a/1.0.0/app/main.css', doc)
    attachAppStylesheet('dev.example.b', '/__apps/dev.example.b/1.0.0/app/main.css', doc)
    attachAppStylesheet('dev.example.a', '/__apps/dev.example.a/1.1.0/app/main.css', doc)
    expect(links.map((link) => [link.rel, link.href])).toEqual([
      ['stylesheet', '/__apps/dev.example.b/1.0.0/app/main.css'],
      ['stylesheet', '/__apps/dev.example.a/1.1.0/app/main.css'],
    ])
    detachAppStylesheet('dev.example.a', doc)
    expect(links.map((link) => link.href)).toEqual(['/__apps/dev.example.b/1.0.0/app/main.css'])
  })
})

describe('app storage', () => {
  test('a host without storage keeps values in memory, as JSON', async () => {
    const host = createAppHost({ app: { id: 'notes', name: 'Notes' } })
    expect(await host.storage.get('draft')).toBeUndefined()
    await host.storage.set('draft', { text: 'hi' })
    expect(await host.storage.get('draft')).toEqual({ text: 'hi' })
    await host.storage.delete('draft')
    expect(await host.storage.get('draft')).toBeUndefined()
  })
})
