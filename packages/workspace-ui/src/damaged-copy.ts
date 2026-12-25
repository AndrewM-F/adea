/**
 * Copies what `key` holds to its quarantine key, as `readPersisted` does for text that does not
 * parse: for a value that reads only in part, before the next save replaces it.
 */
export function keepDamagedCopy(
  storage: Pick<Storage, 'getItem' | 'setItem'> | undefined,
  key: string
): void {
  try {
    const raw = storage?.getItem(key)
    if (raw) storage?.setItem(`${key}:quarantine:v1`, raw)
  } catch {
    // Storage that refuses the copy still holds the value until the next save.
  }
}
