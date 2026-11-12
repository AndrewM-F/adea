// The live desktop's shell restart policy (apps/desktop/scripts/live.mjs):
// a shell source edit restarts the running shell after a short debounce. An edit
// before the shell's first start (Vite still warming up) is ignored, because the
// first start builds the current files anyway.

/**
 * @param {{
 *   currentShell: () => import('node:child_process').ChildProcess | undefined,
 *   restart: (shell: import('node:child_process').ChildProcess) => void,
 *   delayMs?: number,
 *   log?: (message: string) => void,
 * }} options
 * @returns {(file: string | null) => void} the watcher callback
 */
export function createShellRestarter({ currentShell, restart, delayMs = 400, log = () => {} }) {
  let timer
  return (file) => {
    if (!file || file.endsWith('.test.ts')) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      const shell = currentShell()
      if (!shell || shell.exitCode !== null) return
      log(`desktop live: ${file} changed, restarting the shell…`)
      restart(shell)
    }, delayMs)
  }
}
