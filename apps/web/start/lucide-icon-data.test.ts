import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { lucideIconAsData, lucideIconData } from './lucide-icon-data'

const iconsDirectory = join(
  dirname(fileURLToPath(import.meta.resolve('@lucide/solid/package.json'))),
  'dist/source/icons'
)

const archiveArrowUp = `import useLucideIcon from "../useLucideIcon";
var iconData = {
  name: "archive-arrow-up",
  size: 24,
  aliases: ["archive-restore"]
};
var ArchiveArrowUp = (props) => {
  const icon = useLucideIcon(props, iconData);
  const elements = [
    <path vector-effect={icon.vectorEffect()} d={"M12 13v8"} />,
    <rect vector-effect={icon.vectorEffect()} x={"2"} y={"3"} width={"20"} height={"5"} rx={"1"} />
  ];
  return <svg {...icon.attributes()}>{[...elements, props.children]}</svg>;
};
var archive_arrow_up_default = ArchiveArrowUp;
export {
  archive_arrow_up_default as default
};
`

describe('lucideIconAsData', () => {
  test('an icon becomes compact data drawn by the shared Icon', () => {
    expect(lucideIconAsData(archiveArrowUp)).toBe(
      [
        'import Icon from "../Icon";',
        'import { makeIcon } from "virtual:adea-lucide-icon-factory";',
        'export default /* @__PURE__ */ makeIcon(Icon, "archive-arrow-up", ["M12 13v8",["rect",{"x":"2","y":"3","width":"20","height":"5","rx":"1"}]], ["archive-restore"]);',
        '',
      ].join('\n')
    )
  })

  test('omits aliases when absent and preserves non-default size', () => {
    const simple = archiveArrowUp.replace(',\n  aliases: ["archive-restore"]', '')
    expect(lucideIconAsData(simple)).toBe(
      [
        'import Icon from "../Icon";',
        'import { makeIcon } from "virtual:adea-lucide-icon-factory";',
        'export default /* @__PURE__ */ makeIcon(Icon, "archive-arrow-up", ["M12 13v8",["rect",{"x":"2","y":"3","width":"20","height":"5","rx":"1"}]]);',
        '',
      ].join('\n')
    )
    const customSize = simple.replace('size: 24', 'size: 16')
    expect(lucideIconAsData(customSize)).toBe(
      [
        'import Icon from "../Icon";',
        'import { makeIcon } from "virtual:adea-lucide-icon-factory";',
        'export default /* @__PURE__ */ makeIcon(Icon, "archive-arrow-up", ["M12 13v8",["rect",{"x":"2","y":"3","width":"20","height":"5","rx":"1"}]], undefined, 16);',
        '',
      ].join('\n')
    )
  })

  test('a module in any other shape is left alone', () => {
    expect(
      lucideIconAsData('import { default as default2 } from "./alarm-clock-check";')
    ).toBeUndefined()
    expect(
      lucideIconAsData(archiveArrowUp.replace('<path', '<path stroke={props.color}'))
    ).toBeUndefined()
    expect(
      lucideIconAsData(archiveArrowUp.replace('{[...elements, props.children]}', '{elements}'))
    ).toBeUndefined()
    expect(
      lucideIconAsData(archiveArrowUp.replace('size: 24,', 'size: 24,\n  extra: true,'))
    ).toBeUndefined()
  })

  test('every icon the installed @lucide/solid ships is rewritten', () => {
    const icons = readdirSync(iconsDirectory)
      .filter((file) => file.endsWith('.jsx'))
      .map((file) => readFileSync(join(iconsDirectory, file), 'utf8'))
      .filter((source) => source.includes('useLucideIcon'))
    expect(icons.length).toBeGreaterThan(1000)
    const unchanged = icons.filter((source) => lucideIconAsData(source) === undefined)
    expect(unchanged).toEqual([])
  })
})

describe('lucideIconData', () => {
  test('only @lucide/solid icon source modules are transformed', () => {
    const plugin = lucideIconData()
    const transform = plugin.transform as (source: string, id: string) => unknown
    expect(
      transform(archiveArrowUp, '/repo/node_modules/@lucide/solid/dist/source/icons/a.jsx?v=1')
    ).toMatchObject({
      code: expect.stringContaining('makeIcon(Icon, "archive-arrow-up"'),
    })
    expect(
      transform(archiveArrowUp, '/repo/node_modules/@lucide/solid/dist/esm/icons/a.mjs')
    ).toBeNull()
    expect(transform(archiveArrowUp, '/repo/packages/ui/src/icons/a.jsx')).toBeNull()
  })
})

test('the shared icon factory expands compact nodes, preserves live forwarded props, and keeps glyph data fixed', async () => {
  const plugin = lucideIconData()
  const resolveId = plugin.resolveId as (id: string) => string | null
  const load = plugin.load as (id: string) => string | null
  const id = resolveId('virtual:adea-lucide-icon-factory')
  expect(id).not.toBeNull()
  expect(load('another-module')).toBeNull()
  const source = load(id!)!.replace(
    "'@solidjs/web'",
    JSON.stringify(import.meta.resolve('@solidjs/web'))
  )
  const { makeIcon } = (await import(
    `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
  )) as {
    makeIcon<T extends object>(
      draw: (props: T & { icon: object }) => T & { icon: object },
      name: string,
      nodes: (string | [string, Record<string, string>])[],
      aliases?: string[],
      size?: number
    ): (props: T) => T & { icon: object }
  }
  let color = 'red'
  const child = {}
  const Icon = makeIcon<{
    color: string
    children: object
    'aria-label': string
    nonScalingStroke: boolean
    icon: object
  }>(
    (props) => props,
    'archive-arrow-up',
    ['M12 13v8', ['rect', { x: '2', y: '3', width: '20', height: '5', rx: '1' }]],
    ['archive-restore']
  )
  const props = Icon({
    get color() {
      return color
    },
    children: child,
    'aria-label': 'Archive',
    nonScalingStroke: true,
    icon: {},
  })
  expect(props.icon).toEqual({
    name: 'archive-arrow-up',
    size: 24,
    aliases: ['archive-restore'],
    node: [
      ['path', { d: 'M12 13v8' }],
      ['rect', { x: '2', y: '3', width: '20', height: '5', rx: '1' }],
    ],
  })
  expect(props.children).toBe(child)
  expect(props['aria-label']).toBe('Archive')
  expect(props.nonScalingStroke).toBe(true)
  expect(props.color).toBe('red')
  color = 'blue'
  expect(props.color).toBe('blue')
})
