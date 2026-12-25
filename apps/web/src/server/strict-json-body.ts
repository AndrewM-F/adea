import { parseStorableJson, readBoundedText } from './bounded-request-body'

/** A request's JSON body, cut off and refused while it arrives once it is longer than `max` bytes. */
export async function readLimitedJson(request: Request, max: number): Promise<unknown> {
  return parseStorableJson(await readBoundedText(request, max))
}

export const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key))
