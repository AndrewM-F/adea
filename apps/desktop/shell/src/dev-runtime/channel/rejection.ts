// The channel's typed refusal. It lives apart from the authority so that modules which only throw
// or recognise a refusal (identity, the CLI) do not load the whole operation registry with it.
import type { DevErrorCode } from '../../../../../../packages/types/src/dev-runtime-errors'

export class ChannelRejection extends Error {
  readonly code: DevErrorCode
  readonly httpStatus: number
  readonly retryable: boolean

  constructor(code: DevErrorCode, message: string, httpStatus = 401, retryable = false) {
    super(message)
    this.name = 'ChannelRejection'
    this.code = code
    this.httpStatus = httpStatus
    this.retryable = retryable
  }
}
