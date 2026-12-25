// GitButler mode around any harness lane driver (Claude's stream driver, ACP drivers alike):
// - the first prompt of a session creates its GitButler branch (named from the session's title or,
//   failing that, its first prompt) and carries the "stay on your branch" rule;
// - each prompt starts a turn; each structured update is observed, so tool locations are claimed
//   and the turn-end `prompt_response` commits the session's files to its branch.
// Outside GitButler mode (worktrees ON, GitButler missing, Windows) the driver is untouched.
import type { AcpLaneDriver } from '../dev-runtime/harness/acp-lane'
import type { GitButlerHost } from './host'
import { isPlainFolder, sessionBranchRule } from './session-branches'

export type GitButlerDriverInput = Readonly<{
  host: Pick<GitButlerHost, 'gitButlerMode' | 'sessions'>
  /** The session's title, when it has one. */
  sessionTitle?: (runtimeSessionId: string) => string | undefined
  onOutcome?: (runtimeSessionId: string, outcome: unknown) => void
}>

const firstWords = (text: string) => text.trim().split(/\s+/).slice(0, 6).join(' ')

export function withGitButlerSessions(
  driver: AcpLaneDriver,
  input: GitButlerDriverInput
): AcpLaneDriver {
  // connectionId → the session and the checkout it runs in, for GitButler-mode connections only.
  const connections = new Map<string, { sessionId: string; cwd: string }>()
  const ruled = new Set<string>()

  return {
    ...driver,
    async spawn(spawnInput) {
      const onExit = spawnInput.onExit
      const result = await driver.spawn({
        ...spawnInput,
        // A harness that ended on its own ends its GitButler session as a close does.
        onExit: (detail) => {
          const bound = connections.get(spawnInput.connectionId)
          connections.delete(spawnInput.connectionId)
          if (bound) input.host.sessions.end(bound.sessionId)
          onExit?.(detail)
        },
      })
      if (spawnInput.cwd && input.host.gitButlerMode() && !isPlainFolder(spawnInput.cwd))
        connections.set(spawnInput.connectionId, {
          sessionId: spawnInput.runtimeSessionId,
          cwd: spawnInput.cwd,
        })
      return result
    },
    async close(closeInput) {
      const bound = connections.get(closeInput.connectionId)
      connections.delete(closeInput.connectionId)
      // A closed session must not keep claiming files or look mid-turn to the sessions still running.
      if (bound) input.host.sessions.end(bound.sessionId)
      return driver.close(closeInput)
    },
    ...(driver.deliverPrompt
      ? {
          async deliverPrompt(deliver) {
            const bound = connections.get(deliver.connectionId)
            let prompt = deliver.prompt
            if (bound) {
              try {
                const title =
                  input.sessionTitle?.(bound.sessionId)?.trim() || firstWords(deliver.prompt)
                const record = await input.host.sessions.begin({
                  sessionId: bound.sessionId,
                  repoRoot: bound.cwd,
                  title,
                })
                if (!ruled.has(bound.sessionId)) {
                  ruled.add(bound.sessionId)
                  prompt = `${sessionBranchRule(record.branch)}\n\n${deliver.prompt}`
                }
                await input.host.sessions.turnStarted(bound.sessionId)
              } catch (error) {
                // GitButler trouble never blocks the prompt; the work stays uncommitted for the user.
                input.onOutcome?.(bound.sessionId, { kind: 'failed', message: String(error) })
              }
            }
            return driver.deliverPrompt!({ ...deliver, prompt })
          },
        }
      : {}),
    ...(driver.subscribeUpdates
      ? {
          subscribeUpdates(subscribe) {
            return driver.subscribeUpdates!({
              ...subscribe,
              onUpdate: (update) => {
                subscribe.onUpdate(update)
                const bound = connections.get(subscribe.connectionId)
                if (!bound) return
                void input.host.sessions
                  .observe(bound.sessionId, update)
                  .then((outcome) => {
                    if (outcome) input.onOutcome?.(bound.sessionId, outcome)
                  })
                  .catch(() => undefined)
              },
            })
          },
        }
      : {}),
  }
}
