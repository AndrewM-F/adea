import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { compressDevChunk } from './compress-desktop-dev-chunks.ts'

test('leaves the startup graph and unrelated chunks untouched', async () => {
  expect(
    await compressDevChunk('export const value = 1;', 'workspace-mount', 'workspace-mount.js')
  ).toBeNull()
  expect(
    await compressDevChunk('export const value = 1;', 'terminal-attaching', 'terminal-attaching.js')
  ).toBeNull()
})

test.each(['terminal-pane', 'dev-session-chat', 'chart', 'browser-pane', 'editor-mirror'])(
  'keeps %s exports, behavior and license text after compression',
  async (name) => {
    const code = `/*! Dev View fixture */
      export function renderPane(props) {
        const title = props.title;
        const text = title + " - terminal";
        return { title: title, text: text, selected: props.selected === true };
      }
    `
    const result = await compressDevChunk(code, name, `${name}.js`)
    expect(gzipSync(result!.code).byteLength).toBeLessThan(gzipSync(code).byteLength)
    expect(result?.code).toContain('/*! Dev View fixture */')
    expect(result?.map).toContain(`${name}.js`)
    const directory = await mkdtemp(join(tmpdir(), 'adea-dev-chunk-'))
    try {
      const fromSource = async (fileName: string, source: string) => {
        const file = join(directory, fileName)
        await writeFile(file, source)
        return import(pathToFileURL(file).href) as Promise<{
          renderPane: (props: { title: string; selected?: boolean }) => unknown
        }>
      }
      const original = await fromSource('original.mjs', code)
      const optimized = await fromSource('optimized.mjs', result!.code)
      for (const props of [{ title: 'shell' }, { title: 'π', selected: true }]) {
        expect(optimized.renderPane(props)).toEqual(original.renderPane(props))
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
)
