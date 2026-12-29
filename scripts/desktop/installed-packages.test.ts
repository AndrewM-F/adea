import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installedPackages, watchInstalledPackages } from './installed-packages.ts'

let workspace: string
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'adea-packages-'))
  mkdirSync(join(workspace, 'node_modules', '@adea-ai'), { recursive: true })
  mkdirSync(join(workspace, 'node_modules', '.vite'))
})
afterEach(() => rmSync(workspace, { recursive: true, force: true }))

function link(version: string): void {
  const path = join(workspace, 'node_modules', '@adea-ai', 'ui')
  const target = join(workspace, 'store', `ui@${version}`)
  mkdirSync(target, { recursive: true })
  rmSync(path, { recursive: true, force: true })
  symlinkSync(target, path, 'junction')
}

test('a new version and a return to the old one both change what is installed', () => {
  link('0.183.53')
  const before = installedPackages(workspace)
  expect(before).toContain('@adea-ai/ui ')
  expect(before).not.toContain('.vite')
  link('0.183.54')
  expect(installedPackages(workspace)).not.toBe(before)
  link('0.183.53')
  expect(installedPackages(workspace)).toBe(before)
})

test('a workspace with nothing installed reads as empty', () => {
  expect(installedPackages(join(workspace, 'missing'))).toBe('')
})

test('a change is told once, after the install has settled', () => {
  let installed = 'ui 53'
  const changed = watchInstalledPackages(() => installed)
  expect(changed()).toBe(false)
  installed = ''
  expect(changed()).toBe(false)
  installed = 'ui 54'
  expect(changed()).toBe(false)
  expect(changed()).toBe(true)
  expect(changed()).toBe(false)
})

test('an install that ends where it began tells nothing', () => {
  let installed = 'ui 53'
  const changed = watchInstalledPackages(() => installed)
  installed = ''
  expect(changed()).toBe(false)
  installed = 'ui 53'
  expect(changed()).toBe(false)
  expect(changed()).toBe(false)
})
