// The models offered for an installed harness are read from the harness itself: Codex's own
// catalog, Pi's own listing, and a curated alias list only for Claude Code, whose CLI has none.
// These run real stub executables through real discovery and the connection inventory, so the
// listing flow — spawn, parse, bound, validate, store — is the one a device runs. A listing that
// fails, overflows or is unreadable leaves the harness installed with no models, never missing.
import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { harnessFamilySpecs } from '../shell/src/dev-runtime/discovery/families'
import { createRuntimeConnectionInventory } from '../shell/src/dev-runtime/discovery/inventory'
import {
  parseCodexCatalog,
  parsePiTable,
  readHarnessModels,
} from '../shell/src/dev-runtime/discovery/models'
import { createLocalExecutableDiscoverySource } from '../shell/src/dev-runtime/discovery/source'
import {
  checkLaunchOptions,
  harnessLaunchArgs,
} from '../shell/src/dev-runtime/harness/launch-options'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
} as const

// The shape `codex debug models` prints (trimmed): hidden entries are not offered.
const CODEX_CATALOG = JSON.stringify({
  models: [
    {
      slug: 'gpt-6-astra',
      display_name: 'GPT-6-Astra',
      visibility: 'list',
      supported_reasoning_levels: [
        { effort: 'low', description: 'Fast' },
        { effort: 'high', description: 'Deep' },
        { effort: 'ultra', description: 'Delegates' },
        { effort: 'high', description: 'Repeated' },
        { effort: 'Not A Level!', description: 'Junk' },
        { description: 'No effort' },
      ],
    },
    { slug: 'gpt-5.5', display_name: 'GPT-5.5', visibility: 'list' },
    { slug: 'codex-auto-review', display_name: 'Auto review', visibility: 'hide' },
    { slug: '--not-a-model', display_name: 'Leading dash', visibility: 'list' },
    { slug: 'gpt-5.5', display_name: 'Duplicate', visibility: 'list' },
    { display_name: 'No slug', visibility: 'list' },
  ],
})

// The shape `pi --list-models` prints.
const PI_TABLE = [
  'provider        model                                    context  max-out  thinking  images',
  'anthropic       claude-sonnet-4-5                        200K     64K      yes       yes   ',
  'openai          gpt-5.1                                  400K     128K     yes       yes   ',
  'amazon-bedrock  amazon.nova-lite-v1:0                    300K     8.2K     no        yes   ',
].join('\n')

describe('reading a harness catalog', () => {
  test('Codex: lists the visible models by slug and display name, and drops the rest', () => {
    expect(parseCodexCatalog(CODEX_CATALOG)).toEqual([
      {
        id: 'gpt-6-astra',
        displayName: 'GPT-6-Astra',
        // The levels the model advertises, as Codex's own catalog lists them.
        capabilities: ['effort:low', 'effort:high', 'effort:ultra'],
      },
      { id: 'gpt-5.5', displayName: 'GPT-5.5', capabilities: [] },
    ])
  })

  test('Codex: output that is not a catalog reads as no models', () => {
    for (const text of ['', 'not json', '{}', '{"models":"x"}', '[1,2]', 'null'])
      expect(parseCodexCatalog(text)).toEqual([])
  })

  test('Pi: each row is offered as provider/model, the name Pi takes for --model', () => {
    expect(parsePiTable(PI_TABLE).map((model) => model.id)).toEqual([
      'anthropic/claude-sonnet-4-5',
      'openai/gpt-5.1',
      'amazon-bedrock/amazon.nova-lite-v1:0',
    ])
  })

  test('Pi: output without the table header reads as no models', () => {
    expect(parsePiTable('')).toEqual([])
    expect(parsePiTable('No models available. Set an API key.')).toEqual([])
  })

  test('every model a listing offers is one a launch accepts, as the flag the CLI takes', () => {
    for (const model of parseCodexCatalog(CODEX_CATALOG)) {
      expect(checkLaunchOptions('codex', { modelId: model.id })).toEqual({ ok: true })
      expect(harnessLaunchArgs('codex', { modelId: model.id })).toEqual(['-m', model.id])
    }
    for (const model of parsePiTable(PI_TABLE)) {
      expect(checkLaunchOptions('pi', { modelId: model.id })).toEqual({ ok: true })
      expect(harnessLaunchArgs('pi', { modelId: model.id })).toEqual(['--model', model.id])
    }
  })

  test('a listing that does not complete, or throws, reports no models', async () => {
    const codex = harnessFamilySpecs.find((spec) => spec.family === 'codex')!
    const read = (run: Parameters<typeof readHarnessModels>[0]['run']) =>
      readHarnessModels({ source: codex.modelSource, executable: '/bin/codex', env: {}, run })
    expect(await read(async () => null)).toEqual([])
    expect(
      await read(async () => {
        throw new Error('spawn failed')
      })
    ).toEqual([])
  })
})

function writeScript(directory: string, name: string, body: string): void {
  const path = join(directory, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

/** A device whose harnesses answer like the real ones: version, and each family's own listing. */
function device(home: string, behaviour: { codex?: string; pi?: string } = {}): void {
  const bin = join(home, 'bin')
  mkdirSync(bin, { recursive: true })
  const catalog = join(home, 'catalog.json')
  const table = join(home, 'table.txt')
  writeFileSync(catalog, CODEX_CATALOG)
  writeFileSync(table, PI_TABLE)
  writeScript(bin, 'claude', 'echo "2.1.0 (Claude Code)"')
  writeScript(
    bin,
    'codex',
    behaviour.codex ??
      `[ "$1" = "--version" ] && { echo "codex-cli 0.50.0"; exit 0; }\n[ "$1 $2" = "debug models" ] && { /bin/cat ${catalog}; exit 0; }\nexit 2`
  )
  // Pi prints its table on stderr, and lists nothing unless asked to stay offline.
  writeScript(
    bin,
    'pi',
    behaviour.pi ??
      `[ "$1" = "--version" ] && { echo "0.9.0"; exit 0; }\n[ "$1" = "--list-models" ] && [ "$PI_OFFLINE" = "1" ] && { /bin/cat ${table} >&2; exit 0; }\nexit 2`
  )
  writeScript(bin, 'opencode', 'echo "1.0.0"')
}

async function discover(home: string) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-models-data-'))
  try {
    const inventory = createRuntimeConnectionInventory({
      dataDir,
      sources: [
        createLocalExecutableDiscoverySource({
          specs: harnessFamilySpecs,
          env: { HOME: home, PATH: join(home, 'bin') },
        }),
      ],
    })
    const snapshot = await inventory.discover(scope)
    return Object.fromEntries(snapshot.connections.map((entry) => [entry.family, entry]))
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

describe('models through discovery', () => {
  test('each installed harness offers the models its own CLI lists', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-models-'))
    try {
      device(home)
      const found = await discover(home)

      expect(found['codex']!.models.map((model) => model.id)).toEqual(['gpt-6-astra', 'gpt-5.5'])
      expect(found['codex']!.models[0]!.displayName).toBe('GPT-6-Astra')
      // Each Codex model keeps the reasoning levels it advertises; one that advertises none has none.
      expect(found['codex']!.models.map((model) => model.capabilities)).toEqual([
        ['effort:low', 'effort:high', 'effort:ultra'],
        [],
      ])
      // Pi stays offline for the listing, and its table arrives on stderr.
      expect(found['pi']!.models.map((model) => model.id)).toEqual([
        'anthropic/claude-sonnet-4-5',
        'openai/gpt-5.1',
        'amazon-bedrock/amazon.nova-lite-v1:0',
      ])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('Claude Code, which has no listing command, offers its curated aliases', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-models-'))
    try {
      device(home)
      const { 'claude-code': claude } = await discover(home)
      expect(claude!.models.map((model) => model.id)).toEqual(['fable', 'opus', 'sonnet', 'haiku'])
      for (const model of claude!.models)
        expect(checkLaunchOptions('claude-code', { modelId: model.id })).toEqual({ ok: true })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('opencode offers no models, because a launch would not pass one', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-models-'))
    try {
      device(home)
      expect((await discover(home))['opencode']!.models).toEqual([])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('a failing, garbled or oversized listing leaves the harness installed with no models', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-models-'))
    const answersVersion = '[ "$1" = "--version" ] && { echo "0.50.0"; exit 0; }'
    try {
      for (const body of [
        `${answersVersion}\nexit 1`,
        `${answersVersion}\necho "this is not a catalog"`,
        // Five MiB of output: past the bound, so the child is killed and read as nothing.
        `${answersVersion}\n/bin/dd if=/dev/zero bs=1048576 count=5 2>/dev/null`,
      ]) {
        device(home, { codex: body })
        const codex = (await discover(home))['codex']!
        expect(codex.models).toEqual([])
        expect(codex.health).toBe('healthy')
        expect(codex.version).toBe('0.50.0')
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('a listing never sees more than the installed harness: Pi without --list-models support is empty', async () => {
    const home = mkdtempSync(join(tmpdir(), 'adea-models-'))
    try {
      device(home, { pi: '[ "$1" = "--version" ] && { echo "0.1.0"; exit 0; }\nexit 2' })
      const pi = (await discover(home))['pi']!
      expect(pi.models).toEqual([])
      expect(pi.health).toBe('healthy')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
