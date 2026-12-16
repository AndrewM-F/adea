import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { Duplex } from 'node:stream'

import { readHostFacts } from '../../../prerequisites/host'
import { findSbx, spawnSbx } from './sbx'

export type GuestPreviewListener = Readonly<{ port: number; socket: string }>

const SOCKET_ID = /^[a-f0-9]{32}:[1-9][0-9]{0,19}$/
const MAX_LISTENERS = 256

// The socket inode and network namespace are local to the guest. Check before and after
// connecting so a stale selection never forwards bytes to a replacement listener.
const helper = `import hashlib, json, os, socket, sys, threading

def listeners():
    namespace = os.stat('/proc/self/ns/net').st_ino
    with open('/proc/sys/kernel/random/boot_id') as boot:
        epoch = hashlib.sha256((boot.read().strip() + ':' + str(namespace)).encode()).hexdigest()[:32]
    ports = {}
    with open('/proc/net/tcp') as table:
        next(table)
        for index, row in enumerate(table):
            if index == 8192:
                raise ValueError('listener table exceeds budget')
            columns = row.split()
            address, port = columns[1].split(':')
            if columns[3] != '0A' or address not in ('00000000', '0100007F'):
                continue
            port = int(port, 16)
            if port < 1024:
                continue
            ports.setdefault(port, set()).add(columns[9])
    return {port: epoch + ':' + next(iter(inodes)) for port, inodes in ports.items()
            if len(inodes) == 1 and '0' not in inodes}

if sys.argv[1] == 'list':
    print(json.dumps(sorted(listeners().items())[:256]))
else:
    port, identity = int(sys.argv[2]), sys.argv[3]
    if listeners().get(port) != identity:
        sys.exit(1)
    with socket.create_connection(('127.0.0.1', port), timeout=2) as conn:
        if listeners().get(port) != identity:
            sys.exit(1)
        conn.settimeout(90)
        os.write(1, b'\\x01')

        def upload():
            try:
                while chunk := os.read(0, 24576):
                    conn.sendall(chunk)
                conn.shutdown(socket.SHUT_WR)
            except OSError:
                conn.shutdown(socket.SHUT_RDWR)

        threading.Thread(target=upload, daemon=True).start()
        while chunk := conn.recv(24576):
            pending = memoryview(chunk)
            while pending:
                pending = pending[os.write(1, pending):]
`

export function guestPreviewListArgs(name: string): string[] {
  return ['exec', '--no-progress', name, 'python3', '-u', '-c', helper, 'list']
}

export function parseGuestPreviewListeners(stdout: string): readonly GuestPreviewListener[] {
  let entries: unknown
  try {
    entries = JSON.parse(stdout)
  } catch {
    return []
  }
  if (!Array.isArray(entries) || entries.length > MAX_LISTENERS) return []
  const listeners = new Map<number, GuestPreviewListener>()
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) return []
    const [port, socket] = entry
    if (
      typeof port !== 'number' ||
      !Number.isInteger(port) ||
      port < 1024 ||
      port > 65535 ||
      typeof socket !== 'string' ||
      !SOCKET_ID.test(socket) ||
      listeners.has(port)
    )
      return []
    listeners.set(port, { port, socket })
  }
  return [...listeners.values()]
}

export function sandboxPreviewId(name: string, generation: number, listener: GuestPreviewListener) {
  return createHash('sha256')
    .update(JSON.stringify([name, generation, listener.port, listener.socket]))
    .digest('hex')
}

export async function openGuestPreview(
  name: string,
  listener: GuestPreviewListener,
  signal: AbortSignal
): Promise<Duplex> {
  const facts = readHostFacts()
  const executable = findSbx(facts)
  if (!executable) throw new Error('Docker Sandboxes is unavailable')
  signal.throwIfAborted()
  const child = spawnSbx(
    executable,
    [
      '--no-input',
      'exec',
      '--no-progress',
      '-i',
      name,
      'python3',
      '-u',
      '-c',
      helper,
      'attach',
      String(listener.port),
      listener.socket,
    ],
    facts
  )
  child.stderr.resume()
  // Keep the read half independent of stdin: the guest's last response can still
  // be buffered when its input pipe closes.
  const stdio = new Duplex({
    allowHalfOpen: true,
    read() {
      child.stdout.resume()
    },
    write(bytes, encoding, done) {
      child.stdin.write(bytes, encoding, done)
    },
    final(done) {
      child.stdin.end(done)
    },
    destroy(error, done) {
      child.stdout.destroy()
      child.stdin.destroy()
      child.kill()
      done(error)
    },
  })
  child.stdout.on('data', (bytes) => {
    if (!stdio.push(bytes)) child.stdout.pause()
  })
  child.stdout.once('end', () => stdio.push(null))
  child.stdout.on('error', (error) => stdio.destroy(error))
  child.stdin.on('error', (error) => {
    // Write callbacks surface failures. Keep buffered output after the guest closes stdin.
    if ((error as NodeJS.ErrnoException).code !== 'EPIPE') stdio.destroy(error)
  })
  stdio.on('error', () => stdio.destroy())
  child.on('error', (error) => stdio.destroy(error))
  child.once('close', (code) => {
    if (code !== 0) stdio.destroy(new Error('Sandbox preview disconnected'))
  })
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
    let ready: Buffer | null
    while (!(ready = stdio.read(1) as Buffer | null)) {
      deadline.throwIfAborted()
      if (stdio.destroyed || stdio.readableEnded) throw new Error('Sandbox preview unavailable')
      await once(stdio, 'readable', { signal: deadline })
    }
    if (ready[0] !== 1) throw new Error('Invalid Sandbox preview handshake')
    return stdio
  } catch (error) {
    stdio.destroy()
    throw error
  }
}
