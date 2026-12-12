/** The Pi host's session id grammar (runtime-sdk `PiDurableSessionIdSchema`). */
export const PI_RUNTIME_SESSION_ID_PATTERN =
  /^(?:pi-lead:dispatch_[a-f0-9]{32}|ses_[0-9A-HJKMNP-TV-Z]{26})$/

export const isPiRuntimeSessionId = (id: string): boolean => PI_RUNTIME_SESSION_ID_PATTERN.test(id)
