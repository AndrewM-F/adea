// Source control counts a repository as cloned when a checkout on this device has it as any
// remote, not only when the runtime registry has a record for it: Andrew's ~/Developer/Adea/
// control-plane was on disk but listed as "not cloned yet", and his GitHub mirrors listed as
// a second set of uncloned repositories.
import { describe, expect, test } from 'bun:test'

import {
  discoverLocalClones,
  discoveryRoots,
  remoteKey,
  tildePath,
  type BrowsedFolder,
  type LocalClone,
} from '../src/source-control-app/model/local-clones'
import { buildTree, type RemoteRepoFact, type RepoFact } from '../src/source-control-app/model/tree'

const gitlab = (nameWithOwner: string): RemoteRepoFact => ({
  provider: 'gitlab',
  host: 'gitlab.com',
  nameWithOwner,
})
const github = (nameWithOwner: string): RemoteRepoFact => ({
  provider: 'github',
  host: 'github.com',
  nameWithOwner,
})
const ADEA_REPO: RepoFact = {
  id: 'r1',
  provider: 'gitlab',
  host: 'gitlab.com',
  ownerPath: 'adea-ai/adea',
  displayUrl: 'gitlab.com:adea-ai/adea',
  canonicalRoot: '/Users/amf/Developer/Adea/adea',
}
const clone = (name: string, ...remotes: LocalClone['remotes']): LocalClone => ({
  path: `/Users/amf/Developer/Adea/${name}`,
  remotes,
})
const lab = (ownerPath: string) => ({
  provider: 'gitlab' as const,
  host: 'gitlab.com',
  ownerPath,
})
const hub = (ownerPath: string) => ({
  provider: 'github' as const,
  host: 'github.com',
  ownerPath,
})

const rows = (tree: ReturnType<typeof buildTree>) =>
  tree.owners.map((owner) => [
    `${owner.provider}:${owner.owner}`,
    owner.projects.map(
      (row) => `${row.name}${row.local ? ' (local)' : row.remote ? ' (remote)' : ''}`
    ),
  ])

describe('remote identity', () => {
  test('https, ssh, scp-like, ports, user-info, .git and case all agree', () => {
    const key = remoteKey('gitlab.com', 'adea-ai/control-plane')
    expect(remoteKey('GitLab.com:22', '/Adea-AI/Control-Plane.git/')).toBe(key)
    expect(remoteKey('git@gitlab.com', 'adea-ai/control-plane')).toBe(key)
    expect(remoteKey('www.gitlab.com', 'adea-ai/control-plane')).toBe(key)
    expect(remoteKey('github.com', 'adea-ai/control-plane')).not.toBe(key)
    expect(remoteKey('gitlab.com', 'adea-ai/ade/control-plane')).not.toBe(key)
  })
})

describe('cloned on this device', () => {
  test('a checkout on disk lists as cloned, not as "not cloned yet"', () => {
    const tree = buildTree(
      [{ id: 'p1', name: 'Adea', repoIds: ['r1'], archived: false }],
      [ADEA_REPO],
      new Map(),
      {},
      [gitlab('adea-ai/adea'), gitlab('adea-ai/control-plane'), gitlab('adea-ai/brand')],
      [clone('adea', lab('adea-ai/adea')), clone('control-plane', lab('Adea-AI/control-plane'))]
    )
    expect(rows(tree)).toEqual([
      ['gitlab:adea-ai', ['adea', 'control-plane (local)', 'brand (remote)']],
    ])
    const plane = tree.owners[0]!.projects[1]!
    expect(plane.local).toEqual({ path: '/Users/amf/Developer/Adea/control-plane' })
  })

  test('a GitHub mirror of a registered GitLab origin is not listed again', () => {
    const tree = buildTree(
      [{ id: 'p1', name: 'Adea', repoIds: ['r1'], archived: false }],
      [ADEA_REPO],
      new Map(),
      {},
      [gitlab('adea-ai/adea'), github('adea-ai/adea')],
      [clone('adea', lab('adea-ai/adea'), hub('adea-ai/adea'))]
    )
    expect(rows(tree)).toEqual([['gitlab:adea-ai', ['adea']]])
  })

  test('an unregistered checkout stands for its origin only, not also its mirror', () => {
    const tree = buildTree(
      [],
      [],
      new Map(),
      {},
      // The GitHub listing reads first; the checkout's GitLab origin still wins.
      [github('adea-ai/cortana'), gitlab('adea-ai/cortana')],
      [clone('cortana', lab('adea-ai/cortana'), hub('adea-ai/cortana'))]
    )
    expect(rows(tree)).toEqual([['gitlab:adea-ai', ['cortana (local)']]])
  })

  test('a checkout no provider lists still shows, under its first hosted remote', () => {
    const tree = buildTree(
      [],
      [],
      new Map(),
      {},
      [],
      [
        clone(
          'ui',
          { provider: 'other', host: 'git.example.com', ownerPath: 'x/ui' },
          lab('adea-ai/ui')
        ),
        clone('notes', { provider: 'other', host: 'git.example.com', ownerPath: 'me/notes' }),
      ]
    )
    expect(rows(tree)).toEqual([['gitlab:adea-ai', ['ui (local)']]])
  })

  test('a registered checkout gone from disk gives way to the live clone', () => {
    const dead: RepoFact = {
      id: 'r9',
      provider: 'gitlab',
      host: 'gitlab.com',
      ownerPath: 'adea-ai/control-plane',
      displayUrl: 'gitlab.com:adea-ai/control-plane',
      canonicalRoot: '/private/tmp/adea-e2e/control-plane',
      unavailable: true,
    }
    const tree = buildTree(
      [{ id: 'p9', name: 'tmp', repoIds: ['r9'], archived: false }],
      [dead],
      new Map(),
      {},
      [gitlab('adea-ai/control-plane')],
      [clone('control-plane', lab('adea-ai/control-plane'))]
    )
    expect(rows(tree)).toEqual([['gitlab:adea-ai', ['control-plane (local)']]])
    // Without a clone on disk, the old record still binds it: never listed twice.
    const alone = buildTree(
      [{ id: 'p9', name: 'tmp', repoIds: ['r9'], archived: false }],
      [dead],
      new Map(),
      {},
      [gitlab('adea-ai/control-plane')]
    )
    expect(rows(alone)).toEqual([['gitlab:adea-ai', ['control-plane']]])
  })
})

describe('finding checkouts', () => {
  test('roots: siblings of registered checkouts first, then the code folders, once each', () => {
    expect(
      discoveryRoots(
        ['/Users/amf/Developer/Adea/adea', '/Users/amf/Developer/Adea/plugins/'],
        ['~/Developer/', '~/Projects']
      )
    ).toEqual([
      '/Users/amf/Developer/Adea/',
      '/Users/amf/Developer/Adea/adea/',
      '/Users/amf/Developer/Adea/plugins/',
      '~/Developer/',
      '~/Projects/',
    ])
  })

  test('descends a bounded depth, never into a checkout, skipping failures', async () => {
    const tree: Record<string, BrowsedFolder[]> = {
      '~/Developer/': [
        { name: 'Adea', fullPath: '/Users/amf/Developer/Adea' },
        { name: 'node_modules', fullPath: '/Users/amf/Developer/node_modules' },
        { name: 'solo', fullPath: '/Users/amf/Developer/solo', remotes: [hub('amf/solo')] },
      ],
      '/Users/amf/Developer/Adea/': [
        {
          name: 'control-plane',
          fullPath: '/Users/amf/Developer/Adea/control-plane',
          remotes: [lab('adea-ai/control-plane')],
        },
        { name: 'deep', fullPath: '/Users/amf/Developer/Adea/deep' },
      ],
      '/Users/amf/Developer/Adea/deep/': [{ name: 'deeper', fullPath: '/x/deeper' }],
      '/x/deeper/': [{ name: 'too-far', fullPath: '/x/too-far', remotes: [hub('a/b')] }],
    }
    const asked: string[] = []
    const browse = async (directory: string) => {
      asked.push(directory)
      if (directory === '~/Projects/') throw new Error('no folder')
      return tree[directory]
    }
    const found = await discoverLocalClones(browse, ['~/Projects/', '~/Developer/'], {
      maxDepth: 3,
    })
    expect(found.map((entry) => entry.path)).toEqual([
      '/Users/amf/Developer/solo',
      '/Users/amf/Developer/Adea/control-plane',
    ])
    expect(asked).not.toContain('/Users/amf/Developer/Adea/control-plane/')
    expect(asked).not.toContain('/Users/amf/Developer/node_modules/')
    expect(asked).not.toContain('/x/deeper/')
    const capped = await discoverLocalClones(browse, ['~/Developer/'], { maxListings: 1 })
    expect(capped.map((entry) => entry.path)).toEqual(['/Users/amf/Developer/solo'])
  })

  test('shows home paths with a tilde', () => {
    expect(tildePath('/Users/amf/Developer/Adea/ui')).toBe('~/Developer/Adea/ui')
    expect(tildePath('/opt/src/ui')).toBe('/opt/src/ui')
  })
})
