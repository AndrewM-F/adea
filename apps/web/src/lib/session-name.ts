// A readable name for a session that has none of its own. The runtime keys sessions by UUID, and
// the sidebar used to print that UUID. The name is derived from the id, so it is the same on every
// load and every device, and two sessions rarely share one.
const ADJECTIVES = [
  'Amber',
  'Bold',
  'Brisk',
  'Calm',
  'Clever',
  'Coral',
  'Crisp',
  'Dapper',
  'Eager',
  'Fleet',
  'Gentle',
  'Golden',
  'Hazel',
  'Jolly',
  'Keen',
  'Lively',
  'Lucky',
  'Mellow',
  'Misty',
  'Nimble',
  'Noble',
  'Plucky',
  'Quick',
  'Quiet',
  'Rapid',
  'Rosy',
  'Rusty',
  'Sage',
  'Silver',
  'Sleek',
  'Snappy',
  'Steady',
  'Sunny',
  'Swift',
  'Tidy',
  'Vivid',
  'Witty',
  'Zesty',
] as const
const NOUNS = [
  'Badger',
  'Beacon',
  'Comet',
  'Condor',
  'Cricket',
  'Falcon',
  'Ferret',
  'Finch',
  'Gecko',
  'Harbor',
  'Heron',
  'Lark',
  'Lynx',
  'Maple',
  'Marten',
  'Meadow',
  'Orca',
  'Otter',
  'Panda',
  'Pebble',
  'Pine',
  'Quokka',
  'Raven',
  'Reef',
  'Robin',
  'Sparrow',
  'Spruce',
  'Tern',
  'Tiger',
  'Walrus',
  'Willow',
  'Wren',
] as const

function hash(text: string): number {
  // FNV-1a, 32 bit: small, fast and spread well enough for a name pick.
  let value = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index)
    value = Math.imul(value, 0x01000193)
  }
  return value >>> 0
}

/** "Swift Otter" for a session id; the same id always gets the same name. */
export function sessionNameFor(sessionId: string): string {
  const value = hash(sessionId)
  const adjective = ADJECTIVES[value % ADJECTIVES.length]!
  const noun = NOUNS[Math.floor(value / ADJECTIVES.length) % NOUNS.length]!
  return `${adjective} ${noun}`
}
