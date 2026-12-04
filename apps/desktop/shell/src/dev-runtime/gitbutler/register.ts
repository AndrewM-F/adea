// `dev.gitbutler.*`: the GitButler host (../../gitbutler/host.ts). Status is cheap (detection is
// cached); install starts GitButler's official installer in the background and the caller polls
// status for progress; nothing installs without the user's click on the consent card or Settings.
import type { DevError, DevOperation } from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'
import { GitButlerHostError, type GitButlerHost } from '../../gitbutler/host'
import { GitButlerInstallError } from '../../gitbutler/install'

function toDevError(error: unknown): DevError {
  if (error instanceof GitButlerHostError)
    return { code: error.code, retryable: error.code === 'unavailable', message: error.message }
  if (error instanceof GitButlerInstallError)
    return { code: 'unavailable', retryable: true, message: error.message }
  if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error)
    return error as DevError
  return {
    code: 'unavailable',
    retryable: true,
    message: error instanceof Error ? error.message : 'the GitButler host failed',
  }
}

export function registerGitButlerRuntime(
  input: Readonly<{ authority: ChannelAuthority; host: GitButlerHost }>
): readonly DevOperation[] {
  const handlers: Partial<Record<DevOperation, (body: unknown) => Promise<unknown>>> = {
    'dev.gitbutler.status': async (body) => {
      devOperationDecoders['dev.gitbutler.status'].request(body)
      return input.host.status()
    },
    'dev.gitbutler.install': async (body) => {
      devOperationDecoders['dev.gitbutler.install'].request(body)
      return input.host.install()
    },
    'dev.gitbutler.cancelInstall': async (body) => {
      devOperationDecoders['dev.gitbutler.cancelInstall'].request(body)
      return input.host.cancelInstall()
    },
    'dev.gitbutler.setPreferences': async (body) => {
      const decoded = devOperationDecoders['dev.gitbutler.setPreferences'].request(body)
      if (decoded.metrics === 'off' || decoded.metrics === 'kept')
        await input.host.setMetrics(decoded.metrics)
      if (decoded.consent === undefined) return input.host.status()
      return input.host.setConsent(decoded.consent === 'accepted' ? 'accepted' : 'skipped')
    },
    'dev.gitbutler.openApp': async (body) => {
      devOperationDecoders['dev.gitbutler.openApp'].request(body)
      return input.host.openApp()
    },
  }
  for (const [operation, handler] of Object.entries(handlers)) {
    if (!handler) continue
    input.authority.registerCommandProvider(operation as DevOperation, async (command) => {
      try {
        return await handler(command.body)
      } catch (error) {
        throw toDevError(error)
      }
    })
  }
  return Object.keys(handlers) as DevOperation[]
}
