import { expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { identity, onPath } from './orch-toolchain.mjs'

const file = (dir: string, name: string) => {
  const path = join(dir, name)
  writeFileSync(path, 'fixture')
  chmodSync(path, 0o755)
  return realpathSync(path)
}

test('Windows lookup finds native exe files in PATH order and does not skip extensionless launchers', () => {
  const root = mkdtempSync(join(tmpdir(), 'adea-orch-path-'))
  const first = join(root, 'first')
  const second = join(root, 'second')
  mkdirSync(first)
  mkdirSync(second)
  try {
    const later = file(second, 'node.exe')
    const search = [first, second].join(delimiter)
    file(first, 'node.cmd')
    expect(() => onPath('node', search, 'win32')).toThrow('Cannot identify Windows launcher')
    unlinkSync(join(first, 'node.cmd'))
    expect(onPath('node', search, 'win32')).toBe(later)
    const earlier = file(first, 'node.exe')
    expect(onPath('node', search, 'win32')).toBe(earlier)
    file(first, 'node.com')
    expect(() => onPath('node', search, 'win32')).toThrow('Cannot identify Windows launcher')
    unlinkSync(join(first, 'node.com'))
    const wrapper = file(first, 'node')
    expect(onPath('node', search, 'win32')).toBe(wrapper)
    expect(onPath('node', second, 'linux')).toBeUndefined()
    expect(onPath('bun', search, 'win32')).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'win32')(
  'real Windows Node and Bun binaries are identified',
  () => {
    const found = identity()
    expect(found.platform).toStartWith('win32-')
    for (const [name, binary] of [
      ['node', found.node],
      ['bun', found.bun],
    ] as const) {
      expect(binary.version.length).toBeGreaterThan(0)
      const selected = onPath(name, process.env.PATH ?? '')
      expect(selected).toBeDefined()
      const executable = execFileSync(selected!, ['-p', 'process.execPath'], {
        encoding: 'utf8',
      }).trim()
      expect(binary.sha256).toBe(
        createHash('sha256').update(readFileSync(executable)).digest('hex')
      )
    }
  }
)
