import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { importAfterWorkspaceBuild } from './workspace-build-prerequisite'

const missingModule = "Cannot find module '@adea-ai/local-fixture/commands'"
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'adea-workspace-build-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function addWorkspacePackage() {
  const directory = join(root, 'packages', 'local-fixture')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'package.json'), '{"name":"@adea-ai/local-fixture"}')
  return directory
}

function failingImport(error: unknown): () => Promise<never> {
  return () => Promise.reject(error)
}

test('returns the loaded module unchanged', async () => {
  const module = { ready: true }
  expect(await importAfterWorkspaceBuild(async () => module, {}, root)).toEqual({ module })
})

test('explains how to build a known workspace dependency when its dist is missing locally', async () => {
  addWorkspacePackage()
  const result = await importAfterWorkspaceBuild(failingImport(new Error(missingModule)), {}, root)
  expect(result.module).toBeUndefined()
  expect(result.unbuilt).toContain('@adea-ai/local-fixture is not built')
  expect(result.unbuilt).toContain('packages/local-fixture/dist is absent')
  expect(result.unbuilt).toContain('vp run orch:build')
})

test('recognizes an unresolved package as well as an unresolved module', async () => {
  addWorkspacePackage()
  const error = "Cannot find package '@adea-ai/local-fixture'"
  const result = await importAfterWorkspaceBuild(failingImport(error), {}, root)
  expect(result.unbuilt).toContain('@adea-ai/local-fixture is not built')
})

test('fails CI even when a known workspace dependency is not built', async () => {
  addWorkspacePackage()
  const error = new Error(missingModule)
  await expect(importAfterWorkspaceBuild(failingImport(error), { CI: 'true' }, root)).rejects.toBe(
    error
  )
})

test('does not hide a broken import from a workspace package with a dist directory', async () => {
  mkdirSync(join(addWorkspacePackage(), 'dist'))
  const error = new Error(missingModule)
  await expect(importAfterWorkspaceBuild(failingImport(error), {}, root)).rejects.toBe(error)
})

test('does not suggest a build when the workspace package does not exist', async () => {
  const error = new Error(missingModule)
  await expect(importAfterWorkspaceBuild(failingImport(error), {}, root)).rejects.toBe(error)
})

test('preserves an unrelated module initialization error', async () => {
  addWorkspacePackage()
  const error = new TypeError('fixture initialization failed')
  await expect(importAfterWorkspaceBuild(failingImport(error), {}, root)).rejects.toBe(error)
})
