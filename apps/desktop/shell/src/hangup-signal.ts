// Electrobun runs the shell in a worker, where Bun delivers no signal, and hears only SIGINT and
// SIGTERM itself. A SIGHUP (the terminal ADEA was started from closes, or a session ends) therefore
// ended the process on the spot: no `before-quit`, so Cortana, dev servers and players stayed.
// The signal is passed on as the SIGTERM Electrobun quits by. Its handler may only call functions
// that are safe inside one, so it is C, compiled in process as in mac-permissions-native.ts.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cc, FFIType } from 'bun:ffi'

const SIGHUP = 1
const SIGTERM = 15

const HANGUP_SOURCE = `
extern int getpid(void);
extern int kill(int, int);
extern void *signal(int, void (*)(int));

static void adea_hangup(int number) { kill(getpid(), ${SIGTERM}); }

/* Started to outlive its terminal (nohup), it goes on ignoring the signal: SIG_IGN is 1. */
void adea_quit_on_hangup(void) {
  if (signal(${SIGHUP}, adea_hangup) == (void *)1) signal(${SIGHUP}, (void (*)(int))1);
}
`

/** Kept for the process: the handler's code lives as long as its library. */
let library: unknown

/** Linux only: macOS starts ADEA without a terminal. Elsewhere, and where it cannot, does nothing. */
export function quitOnHangup(platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'linux' || library) return
  let folder: string | undefined
  try {
    folder = mkdtempSync(join(tmpdir(), 'adea-hangup-'))
    const source = join(folder, 'hangup.c')
    writeFileSync(source, HANGUP_SOURCE, { mode: 0o600 })
    const compiled = cc({
      source,
      symbols: { adea_quit_on_hangup: { args: [], returns: FFIType.void } },
    })
    library = compiled
    compiled.symbols.adea_quit_on_hangup()
  } catch {
    // Without it a hangup ends ADEA at once, as before.
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true })
  }
}
