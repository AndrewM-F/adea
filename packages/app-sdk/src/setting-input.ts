// How a settings field takes what a person typed: shared by the page that draws the fields and the
// check on stored values. Kept out of settings.ts, whose exports installed apps read.

/** The longest text a `text` field keeps when it names no `maxLength`. */
export const TEXT_SETTING_MAX_LENGTH = 2000

/**
 * What a person typed into a number field, moved to the nearest end of its range; undefined when it
 * is no number, so the field keeps the value it has.
 */
export function numberInRange(
  field: Readonly<{ min?: number; max?: number }>,
  typed: string
): number | undefined {
  const value = typed.trim() === '' ? Number.NaN : Number(typed)
  if (!Number.isFinite(value)) return undefined
  return Math.min(field.max ?? value, Math.max(field.min ?? value, value))
}
