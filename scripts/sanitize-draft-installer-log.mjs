// Draft CI evidence is an untrusted hint, never a release receipt. Emit only
// fixed labels, and never copy raw candidate-controlled output into artifacts.
import {
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const stages = [
  'guard-installed',
  'entry-permitted',
  'serve-enter',
  'serve-return',
  'document-request',
  'script-request',
  'bridge-request',
  'handshake-request',
  'bootstrap-request',
  'probe-request',
  'probe-request-rejected',
  'probe-origin-absent',
  'probe-origin-null',
  'probe-origin-other',
  'probe-referrer-absent',
  'probe-referrer-root',
  'probe-referrer-other',
  'probe-fetch-site-absent',
  'probe-fetch-site-same-origin',
  'probe-fetch-site-other',
  'probe-evidence-invalid',
  'probe-accepted',
]
export function sanitizeDraftInstallerLog(text) {
  const output = ['Untrusted draft diagnostic; not a release qualification.']
  const lines = new Set(text.split(/\r?\n/))
  for (const stage of stages) if (lines.has(stage)) output.push(stage)
  const count = /(?:^|[ ,])shortcutCount=([012])(?:[ ,]|$)/m.exec(text)
  if (count) output.push(`shortcutCount=${count[1]}`)
  const child = /^installer child PowerShell: (present|absent|unavailable)$/m.exec(text)
  if (child) output.push(`installer child PowerShell: ${child[1]}`)
  for (const state of ['installed', 'guardAck', 'permit', 'rendererProof']) {
    const match = new RegExp(`(?:^|[ ,])${state}=(true|false)(?:[ ,]|$)`, 'm').exec(text)
    if (match) output.push(`${state}=${match[1]}`)
  }
  return `${output.join('\n')}\n`
}

export function writeDraftInstallerLog(input, output) {
  let text = ''
  let fd
  try {
    if (lstatSync(input).isSymbolicLink()) throw new Error('Unsafe diagnostic input')
    fd = openSync(input, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 128 * 1024) throw new Error('Unsafe diagnostic input')
    const buffer = Buffer.alloc(128 * 1024 + 1)
    const length = readSync(fd, buffer, 0, buffer.length, 0)
    if (length > 128 * 1024) throw new Error('Unsafe diagnostic input')
    text = buffer.subarray(0, length).toString('utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  // Refuse a pre-existing output directory or file; never follow candidate paths.
  mkdirSync(dirname(output))
  writeFileSync(output, sanitizeDraftInstallerLog(text), { flag: 'wx', mode: 0o600 })
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 4) throw new Error('Expected input and output paths')
  writeDraftInstallerLog(process.argv[2], process.argv[3])
}
