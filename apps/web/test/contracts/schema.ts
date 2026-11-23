// A small closed-shape validator for encoded response bodies (adea#286 R1, R2; adea#287 A2).
//
// Each family's contract is written from the client's own type in packages/types or
// packages/api-client. Objects are closed: a key not in the schema is a problem, a required key
// that is absent is a problem, and an optional key may be absent but never carries undefined.

export type Problem = string

export type Schema =
  | { k: 'str' }
  | { k: 'num' }
  | { k: 'bool' }
  | { k: 'lit'; v: string | number | boolean }
  | { k: 'enum'; v: readonly string[] }
  | { k: 're'; re: RegExp; what: string }
  | { k: 'nullable'; s: Schema }
  | { k: 'arr'; s: Schema }
  | { k: 'rec'; s: Schema }
  | { k: 'union'; s: readonly Schema[] }
  | { k: 'obj'; req: Record<string, Schema>; opt?: Record<string, Schema> }
  | { k: 'any' }

export const str: Schema = { k: 'str' }
export const num: Schema = { k: 'num' }
export const bool: Schema = { k: 'bool' }
export const any: Schema = { k: 'any' }
export const lit = (v: string | number | boolean): Schema => ({ k: 'lit', v })
export const oneOf = (v: readonly string[]): Schema => ({ k: 'enum', v })
export const nullable = (s: Schema): Schema => ({ k: 'nullable', s })
export const arr = (s: Schema): Schema => ({ k: 'arr', s })
export const rec = (s: Schema): Schema => ({ k: 'rec', s })
export const union = (...s: Schema[]): Schema => ({ k: 'union', s })
export const re = (r: RegExp, what: string): Schema => ({ k: 're', re: r, what })
export const obj = (req: Record<string, Schema>, opt: Record<string, Schema> = {}): Schema => ({
  k: 'obj',
  req,
  opt,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function check(schema: Schema, value: unknown, path: string): Problem[] {
  switch (schema.k) {
    case 'any':
      return []
    case 'str':
      return typeof value === 'string' ? [] : [`${path}: not a string`]
    case 'num':
      return typeof value === 'number' && Number.isFinite(value) ? [] : [`${path}: not a number`]
    case 'bool':
      return typeof value === 'boolean' ? [] : [`${path}: not a boolean`]
    case 'lit':
      return value === schema.v ? [] : [`${path}: not ${String(schema.v)}`]
    case 'enum':
      return schema.v.includes(value as string) ? [] : [`${path}: not one of ${schema.v.join('|')}`]
    case 're':
      return typeof value === 'string' && schema.re.test(value)
        ? []
        : [`${path}: not ${schema.what}`]
    case 'nullable':
      return value === null ? [] : check(schema.s, value, path)
    case 'union': {
      const attempts = schema.s.map((s) => check(s, value, path))
      return attempts.some((p) => p.length === 0) ? [] : [`${path}: matches no variant`]
    }
    case 'arr': {
      if (!Array.isArray(value)) return [`${path}: not an array`]
      return value.flatMap((item, index) => check(schema.s, item, `${path}[${index}]`))
    }
    case 'rec': {
      if (!isRecord(value)) return [`${path}: not an object`]
      return Object.entries(value).flatMap(([key, item]) => check(schema.s, item, `${path}.${key}`))
    }
    case 'obj': {
      if (!isRecord(value)) return [`${path}: not an object`]
      const found: Problem[] = []
      const opt = schema.opt ?? {}
      for (const key of Object.keys(value)) {
        if (!(key in schema.req) && !(key in opt)) {
          found.push(`${path}: unexpected key ${key}`)
          continue
        }
        if (value[key] === undefined) found.push(`${path}.${key}: undefined`)
      }
      for (const [key, s] of Object.entries(schema.req)) {
        if (!(key in value)) found.push(`${path}: missing key ${key}`)
        else found.push(...check(s, value[key], `${path}.${key}`))
      }
      for (const [key, s] of Object.entries(opt))
        if (key in value && value[key] !== undefined)
          found.push(...check(s, value[key], `${path}.${key}`))
      return found
    }
  }
}

/** Checks a body against a schema; returns the problems, empty when the body conforms. */
export function problems(schema: Schema, value: unknown, path = 'body'): Problem[] {
  return check(schema, value, path)
}
