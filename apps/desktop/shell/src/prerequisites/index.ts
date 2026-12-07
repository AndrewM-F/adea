// The prerequisite service as the desktop runtime builds it: Git, GitButler (over the shared
// GitButler host) and Docker Sandboxes, checked and installed on this machine.
import type { GitButlerHost } from '../gitbutler/host'
import { runProcess } from '../gitbutler/install'
import { createDockerSandboxesProvider } from './docker-sandboxes'
import { createGitProvider } from './git'
import { createGitButlerProvider } from './gitbutler'
import { fileProbe, readHostFacts } from './host'
import { createPrerequisiteService, fileDeferralStore, type PrerequisiteService } from './service'

export function createHostPrerequisiteService(
  input: Readonly<{ dataDir: string; gitButler: GitButlerHost }>
): PrerequisiteService {
  const facts = readHostFacts()
  const tools = { facts, run: runProcess, files: fileProbe }
  return createPrerequisiteService({
    facts,
    providers: [
      createGitProvider(tools),
      createGitButlerProvider({ host: input.gitButler, facts }),
      createDockerSandboxesProvider(tools),
    ],
    deferrals: fileDeferralStore(input.dataDir),
  })
}
