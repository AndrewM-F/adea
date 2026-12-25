import { expect, test } from 'bun:test'
import { Terminal } from '@xterm/xterm'
import { installHostAnswers, packedColor } from '../src/terminal/color-scheme'

/** Each query a program may send; the renderer answers all of them unless it is told not to. */
const QUERIES = {
  'primary device attributes': '\x1b[c',
  'secondary device attributes': '\x1b[>c',
  status: '\x1b[5n',
  'cursor position': '\x1b[6n',
  'private cursor position': '\x1b[?6n',
  'ANSI mode report': '\x1b[4$p',
  'private mode report': '\x1b[?2004$p',
  'setting report': '\x1bP$qm\x1b\\',
}

function answers(silent: boolean) {
  const terminal = new Terminal({ allowProposedApi: true })
  const heard: string[] = []
  terminal.onData((data) => heard.push(data))
  const installed = silent ? installHostAnswers(terminal) : undefined
  return {
    terminal,
    installed,
    async ask(bytes: string) {
      heard.length = 0
      await new Promise<void>((done) => terminal.write(bytes, done))
      return [...heard]
    },
  }
}

test('a renderer whose host answers the program stays silent', async () => {
  const usual = answers(false)
  const silent = answers(true)
  for (const [name, bytes] of Object.entries(QUERIES)) {
    expect([name, (await usual.ask(bytes)).length]).toEqual([name, 1])
    expect([name, await silent.ask(bytes)]).toEqual([name, []])
  }
  silent.installed!.dispose()
  expect(await silent.ask('\x1b[c')).toHaveLength(1)
})

test('what is not a query still reaches the renderer', async () => {
  const { terminal, ask } = answers(true)
  await ask('\x1b[?2004h\x1b[31mred\x1b[0m\r\nnext')
  expect(terminal.modes.bracketedPasteMode).toBe(true)
  expect(terminal.buffer.active.getLine(1)?.translateToString(true)).toBe('next')
})

test('theme colours are packed for the host', () => {
  expect(packedColor('#1e1e2e')).toBe(0x1e1e2e)
  expect(packedColor('rgb(255, 0, 16)')).toBe(0xff0010)
  expect(packedColor(undefined)).toBeUndefined()
})
