import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pruneCefLocales } from '../shell/scripts/prune-cef-locales'

function build(): string {
  return mkdtempSync(join(tmpdir(), 'adea-cef-locales-'))
}

function pack(path: string, bytes = 'pak'): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, bytes)
}

test('macOS keeps the English lproj packs and removes the rest', async () => {
  const root = build()
  try {
    const resources = join(
      root,
      'Adea.app/Contents/Frameworks/Chromium Embedded Framework.framework/Resources'
    )
    const kept = ['en.lproj', 'en_GB.lproj', 'en_FEMININE.lproj', 'en_GB_NEUTER.lproj']
    for (const name of [...kept, 'de.lproj', 'zh_CN.lproj', 'es_419_NEUTER.lproj'])
      pack(join(resources, name, 'locale.pak'), 'x'.repeat(10))
    pack(join(resources, 'resources.pak'))
    expect(await pruneCefLocales(root)).toBe(30)
    expect(readdirSync(resources).toSorted()).toEqual([...kept, 'resources.pak'].toSorted())
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Linux and Windows keep the English locale packs and remove the rest', async () => {
  const root = build()
  try {
    const locales = join(root, 'Adea/bin/cef/locales')
    const kept = ['en-US.pak', 'en-GB.pak', 'en-US_FEMININE.pak', 'en-US.pak.info']
    for (const name of [...kept, 'fr.pak', 'pt-BR.pak', 'ja_NEUTER.pak']) pack(join(locales, name))
    expect(await pruneCefLocales(root)).toBe(9)
    expect(readdirSync(locales).toSorted()).toEqual(kept.toSorted())
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a locale folder without its English pack, or outside CEF, is left whole', async () => {
  const root = build()
  try {
    const resources = join(
      root,
      'Adea.app/Contents/Frameworks/Chromium Embedded Framework.framework/Resources'
    )
    pack(join(resources, 'de.lproj', 'locale.pak'))
    pack(join(root, 'app/locales/fr.pak'))
    pack(join(root, 'app/client/de.lproj/strings'))
    expect(await pruneCefLocales(root)).toBe(0)
    expect(existsSync(join(resources, 'de.lproj'))).toBeTrue()
    expect(existsSync(join(root, 'app/locales/fr.pak'))).toBeTrue()
    expect(existsSync(join(root, 'app/client/de.lproj/strings'))).toBeTrue()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('links are not followed', async () => {
  const root = build()
  const outside = build()
  try {
    pack(join(outside, 'locales/en-US.pak'))
    pack(join(outside, 'locales/fr.pak'))
    symlinkSync(join(outside, 'locales'), join(root, 'locales'))
    expect(await pruneCefLocales(root)).toBe(0)
    expect(existsSync(join(outside, 'locales/fr.pak'))).toBeTrue()
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('a system webview bundle (macOS, Windows) has no CEF packs and is left alone', async () => {
  const root = build()
  try {
    // An app's own resources may use the same folder names; without CEF nothing is CEF's.
    const resources = join(root, 'Adea.app/Contents/Resources')
    pack(join(resources, 'app/client/assets/de.lproj/strings.txt'))
    pack(join(resources, 'app/client/locales/fr.json'))
    expect(await pruneCefLocales(root)).toBe(0)
    expect(existsSync(join(resources, 'app/client/assets/de.lproj/strings.txt'))).toBeTrue()
    expect(existsSync(join(resources, 'app/client/locales/fr.json'))).toBeTrue()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
