// Writes an app package archive (.tar.gz) the App Library can install from a link: POSIX ustar,
// with a pax `path` record for a path past ustar's 100 bytes, regular files only (0644, or 0755
// for an executable), fixed owner and time so the same files give the same archive. tar.ts reads
// exactly this.
import { gzipSync } from 'node:zlib'

const BLOCK = 512

export type PackFile = Readonly<{ path: string; data: Uint8Array; executable?: boolean }>

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, '0')}\0`
}

function header(name: string, size: number, mode: number, type: '0' | 'x'): Buffer {
  const block = Buffer.alloc(BLOCK)
  block.write(name, 0, 100, 'utf8')
  block.write(octal(mode, 8), 100, 8, 'ascii')
  block.write(octal(0, 8), 108, 8, 'ascii')
  block.write(octal(0, 8), 116, 8, 'ascii')
  block.write(octal(size, 12), 124, 12, 'ascii')
  block.write(octal(0, 12), 136, 12, 'ascii')
  block.fill(' ', 148, 156)
  block.write(type, 156, 1, 'ascii')
  block.write('ustar\0', 257, 6, 'ascii')
  block.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return block
}

function padded(data: Uint8Array): Buffer[] {
  const rest = data.length % BLOCK
  return rest === 0 ? [Buffer.from(data)] : [Buffer.from(data), Buffer.alloc(BLOCK - rest)]
}

/** A pax record (`<length> path=<value>\n`), whose length counts its own digits. */
function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`
  let length = Buffer.byteLength(body) + 1
  while (Buffer.byteLength(`${length}${body}`) !== length) length += 1
  return Buffer.from(`${length}${body}`)
}

/** The gzip-compressed tar of `files`, in the order given. */
export function packTarGz(files: readonly PackFile[]): Buffer {
  const parts: Buffer[] = []
  for (const file of files) {
    if (Buffer.byteLength(file.path) > 100) {
      const record = paxRecord('path', file.path)
      parts.push(header('PaxHeader', record.length, 0o644, 'x'), ...padded(record))
    }
    const name = Buffer.byteLength(file.path) > 100 ? file.path.slice(0, 100) : file.path
    parts.push(header(name, file.data.length, file.executable ? 0o755 : 0o644, '0'))
    parts.push(...padded(file.data))
  }
  parts.push(Buffer.alloc(BLOCK * 2))
  return gzipSync(Buffer.concat(parts))
}
