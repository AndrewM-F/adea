import { expect, test } from 'bun:test'
import { parseArguments } from './main'

test('inline values keep everything after the first equals sign', () => {
  const { flags, positionals } = parseArguments([
    'serve',
    '--name=a=b\nc',
    '--listen=',
    '--port',
    '4000',
  ])
  expect(positionals).toEqual(['serve'])
  expect(flags.get('name')).toBe('a=b\nc')
  expect(flags.get('listen')).toBe('')
  expect(flags.get('port')).toBe('4000')
})

test('an absent inline value stays distinct from an empty one', () => {
  const { flags, positionals } = parseArguments(['--listen', 'lan', '--name=', 'next'])
  expect(flags.get('listen')).toBe(true)
  expect(flags.get('name')).toBe('')
  expect(positionals).toEqual(['lan', 'next'])
})

test('invalid options still fail even when help or version was requested', () => {
  expect(() => parseArguments(['--help', '--=x'])).toThrow('-- is not an option')
  expect(() => parseArguments(['--version', '--port', '--help'])).toThrow('--port needs a value')
  expect(() => parseArguments(['--help='])).toThrow('--help takes no value')
})
