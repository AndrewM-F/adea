/** A request's JSON body, refused with a `RangeError` when it is longer than `max`. */
export async function readLimitedJson(request: Request, max: number): Promise<unknown> {
  if (Number(request.headers.get('content-length') ?? 0) > max) throw new RangeError()
  const text = await request.text()
  if (text.length > max) throw new RangeError()
  return JSON.parse(text)
}

export const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key))
