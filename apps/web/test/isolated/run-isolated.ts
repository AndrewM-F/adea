// Runs one route-pin file in its own `bun test` process. Those files replace @tanstack/solid-router,
// @adea-ai/db and other shared modules, and bun's module mocks would otherwise leak into every other
// test file of the suite that shares this process.
import { expect } from 'bun:test'

export async function expectIsolatedPassing(file: string): Promise<void> {
  const appRoot = new URL('../..', import.meta.url).pathname
  const child = Bun.spawn([process.execPath, 'test', `test/isolated/${file}`], {
    cwd: appRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const output = `${stdout}${stderr}`
  expect({ file, code, tail: output.slice(-1500) }).toEqual({
    file,
    code: 0,
    tail: expect.any(String),
  })
  expect(output).toMatch(/\b0 fail\b/u)
}
