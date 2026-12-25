import type { WorkspaceHomeBackupService } from '@adea-ai/workspace-ui/platform'

/** Characters of a backup file in one call: with every one escaped it still fits the shell's limit. */
const PART = 120_000

type Invoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>
type Refused = Readonly<{ ok: false; code: string }>

/** Settings › Home backup over the shell's `local_home_backup` command. */
export function createHomeBackupService(invoke: Invoke): WorkspaceHomeBackupService {
  const call = <T>(operation: string, input: Record<string, unknown>) =>
    invoke<T>('local_home_backup', { operation, ...input })
  return {
    export: (workspaceId, passphrase) => call('export', { workspaceId, passphrase }),
    async restore(workspaceId, passphrase, file) {
      // A backup is plain ASCII, so a part's size is known from its length.
      if (/[^\t\n\r -~]/.test(file)) return { ok: false, code: 'invalid' }
      for (let part = 0; part === 0 || part * PART < file.length; part += 1) {
        const content = file.slice(part * PART, (part + 1) * PART)
        const sent = await call<Refused | { ok: true }>('send', { workspaceId, part, content })
        if (!sent.ok) return sent
      }
      return call('restore', { workspaceId, passphrase })
    },
    history: (workspaceId) => call('history', { workspaceId }),
  }
}
