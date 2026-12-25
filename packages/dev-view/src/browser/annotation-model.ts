/*
 * Copyright (c) 2026 T3 Tools Inc.
 * Licensed under the MIT License.
 *
 * Annotation interaction model, substantially transcribed from t3code
 * apps/desktop/src/preview/AnnotationKeyboard.ts and its test file (MIT),
 * revision 77bca8b2d76a1f42552e5eee7d277fcb1160347a. See NOTICE and
 * docs/research/dev-view-donor-audit.md.
 */

export type AnnotationSubmission = 'attach' | 'send'

/** Enter = attach, Cmd/Ctrl+Enter = send, Shift+Enter = newline, IME = null. */
export function resolveAnnotationSubmission(event: {
  readonly key: string
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly shiftKey: boolean
  readonly isComposing: boolean
}): AnnotationSubmission | null {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return null
  return event.metaKey || event.ctrlKey ? 'send' : 'attach'
}
