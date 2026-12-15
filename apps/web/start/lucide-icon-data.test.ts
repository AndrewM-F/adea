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
  test('an icon becomes its elements as data, drawn by the shared Icon', () => {
    expect(lucideIconAsData(archiveArrowUp)).toBe(
      [
        'import Icon from "../Icon";',
        'var iconData = {\n  name: "archive-arrow-up",\n  size: 24,\n  aliases: ["archive-restore"], node: [["path",{"d":"M12 13v8"}],["rect",{"x":"2","y":"3","width":"20","height":"5","rx":"1"}]] };',
        'var LucideIcon = (props) => <Icon {...props} icon={iconData} />;',
        'export { LucideIcon as default };',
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
      code: expect.stringContaining('<Icon {...props} icon={iconData} />'),
    })
    expect(
      transform(archiveArrowUp, '/repo/node_modules/@lucide/solid/dist/esm/icons/a.mjs')
    ).toBeNull()
    expect(transform(archiveArrowUp, '/repo/packages/ui/src/icons/a.jsx')).toBeNull()
  })
})
