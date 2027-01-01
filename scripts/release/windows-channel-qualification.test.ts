import { afterEach, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { MIRROR, pickArtifact } from './mirror-artifact.ts'
import { hasPlanner, stage } from './package-channels.ts'
import {
  extractStandalonePayload,
  observe,
  observeFixtureRepro,
  parseWingetValidationExit,
  rehearseBootstrapUpgrade,
  wingetCommand,
  wingetValidateCommand,
  wingetValidationAccepted,
} from './windows-channel-native.ts'
import {
  acceptReceipt,
  ARTIFACT_PREFIX,
  assetOf,
  main,
  type Observed,
  previousTags,
  scoopReceipt,
  smokePassed,
  version,
  wingetPassed,
  wingetReceipt,
} from './windows-channel-qualification.ts'

const root = join(import.meta.dir, '../..')
const url = (id: number) => `https://api.github.com/repos/${MIRROR}/actions/artifacts/${id}/zip`
const tag = 'v0.167.0'
const exe = { name: `Adea-${tag}-windows-x64-Setup.exe`, size: 10, sha256: 'a'.repeat(64) }
const zst = { name: `Adea-${tag}-windows-x64.tar.zst`, size: 20, sha256: 'b'.repeat(64) }
const plan = { tag, sourceSha: 'c'.repeat(40), winget: exe, scoop: zst }
const allGood: Observed = {
  host: 'Microsoft Windows 11 Pro build 26100',
  windows: {
    caption: 'Microsoft Windows 11 Pro',
    productType: 1,
    build: 26100,
    architecture: 'X64',
  },
  scoop: { installed: true, shim: true, managerMarker: true, uninstalled: true },
  winget: {
    freshInstall: true,
    launch: true,
    upgrade: true,
    profileRetained: true,
    managerOwnsUpdates: true,
    unattended: true,
    uninstall: true,
    authenticode: false,
  },
  setup: { overOpenApp: true, uninstall: true },
}

test('release tags compare as versions and the upgrade run starts from the newest older one', () => {
  expect(version('v0.167.0')).toEqual([0, 167, 0])
  expect(version('0.167.0')).toBeUndefined()
  const ledger = {
    releases: [
      { tag: 'v0.99.9' },
      { tag: 'v0.166.2' },
      { tag: 'v0.167.0' },
      { tag: 'v0.168.0' },
      {},
    ],
  }
  expect(previousTags(ledger, tag)).toEqual(['v0.166.2', 'v0.99.9'])
  expect(previousTags(ledger, 'v0.99.9')).toEqual([])
  expect(previousTags(null, tag)).toEqual([])
})

test('a release asset must be listed exactly once with a size and digest', () => {
  expect(assetOf({ tag, assets: [exe, zst] }, exe.name)).toEqual(exe)
  expect(() => assetOf({ tag, assets: [exe, exe] }, exe.name)).toThrow('exactly one')
  expect(() => assetOf({ tag, assets: [{ ...exe, sha256: 'x' }] }, exe.name)).toThrow()
  expect(() => assetOf({ tag, assets: [] }, exe.name)).toThrow()
})

test('an unsigned Windows 11 workstation run makes passing Scoop and WinGet receipts', () => {
  const scoop = scoopReceipt(plan, allGood)
  expect(scoop).toMatchObject({ tag, passed: true, asset: zst })
  const winget = wingetReceipt(plan, allGood)
  expect(winget).toMatchObject({
    schema: 'stable-catalog.v1',
    channel: 'winget',
    platform: 'windows-x64',
    sourceSha: plan.sourceSha,
    asset: exe,
    windows11: true,
    authenticode: false,
  })
  // Windows 10 is not claimed for this host, and the host is stated in the receipt.
  expect('windows10' in winget).toBeFalse()
  expect(winget.host).toContain('Windows 11')
  // No silent flags: the catalog writes the standalone Setup.exe's package-manager switch itself.
  expect('silent' in winget).toBeFalse()
})

test('every failed check is recorded as false, never as passing', () => {
  const failed = structuredClone(allGood)
  failed.scoop.uninstalled = false
  expect(scoopReceipt(plan, failed).passed).toBeFalse()
  const noUpgrade = structuredClone(allGood)
  noUpgrade.winget.upgrade = null
  noUpgrade.winget.profileRetained = null
  expect(wingetReceipt(plan, noUpgrade)).toMatchObject({ upgrade: false, profileRetained: false })
  const old = structuredClone(allGood)
  old.windows.build = 19045
  expect(wingetReceipt(plan, old).windows11).toBeFalse()
})

test('only the newest unexpired artifact for exactly this tag on the mirror is fetched', () => {
  const row = (id: number, name: string, created: string, expired = false) => ({
    id,
    name,
    expired,
    created_at: created,
    archive_download_url: url(id),
    workflow_run: { id, repository_id: 7, head_repository_id: 7 },
  })
  const listing = {
    artifacts: [
      row(1, ARTIFACT_PREFIX + tag, '2026-12-20T01:00:00Z'),
      row(2, ARTIFACT_PREFIX + tag, '2026-12-21T01:00:00Z'),
      row(3, ARTIFACT_PREFIX + tag, '2026-12-22T01:00:00Z', true),
      row(4, `${ARTIFACT_PREFIX}v0.167.01`, '2026-12-23T01:00:00Z'),
      {
        ...row(5, ARTIFACT_PREFIX + tag, '2026-12-24T01:00:00Z'),
        archive_download_url: 'https://example.com/x',
      },
      {
        ...row(6, ARTIFACT_PREFIX + tag, '2026-12-25T01:00:00Z'),
        workflow_run: { id: 6, repository_id: 7, head_repository_id: 8 },
      },
      { ...row(7, ARTIFACT_PREFIX + tag, '2026-12-26T01:00:00Z'), workflow_run: undefined },
    ],
  }
  expect(pickArtifact(listing, ARTIFACT_PREFIX + tag)).toEqual({ id: 2, url: url(2) })
  const named = url(8).replace(MIRROR, 'AndrewM-F/adea')
  expect(
    pickArtifact(
      { artifacts: [{ ...row(8, 'any', '2026-12-20T01:00:00Z'), archive_download_url: named }] },
      'any'
    )
  ).toEqual({ id: 8, url: named })
  expect(pickArtifact({ artifacts: [] }, tag)).toBeUndefined()
  expect(pickArtifact(null, tag)).toBeUndefined()
})

test('a downloaded receipt is kept only for its own channel and tag', () => {
  expect(acceptReceipt('scoop.json', scoopReceipt(plan, allGood), tag)).toBeTrue()
  expect(acceptReceipt('winget.json', wingetReceipt(plan, allGood), tag)).toBeTrue()
  expect(acceptReceipt('winget.json', scoopReceipt(plan, allGood), tag)).toBeFalse()
  expect(acceptReceipt('scoop.json', scoopReceipt(plan, allGood), 'v0.166.0')).toBeFalse()
  expect(acceptReceipt('other.json', { tag }, tag)).toBeFalse()
})

test('only WinGet install accepts package agreements and commands run unattended', () => {
  const install = wingetCommand({ manifestDir: "C:\\Runner's Files\\Adea" })
  const validate = wingetValidateCommand("C:\\Runner's Files\\Adea")
  const remove = wingetCommand('uninstall')
  expect(install).toContain("winget install --manifest 'C:\\Runner''s Files\\Adea'")
  expect(install).toContain('--accept-package-agreements')
  expect(validate).toBe(
    "winget validate --manifest 'C:\\Runner''s Files\\Adea' --disable-interactivity; $adeaWinGetExit = $LASTEXITCODE; Write-Output ('ADEA_WINGET_VALIDATE_EXIT=' + $adeaWinGetExit); exit $adeaWinGetExit"
  )
  expect(remove).toStartWith('winget uninstall --name Adea --exact ')
  expect(remove).not.toContain('--accept-package-agreements')
  for (const command of [install, remove]) {
    expect(command).toContain('--silent')
    expect(command).toContain('--accept-source-agreements')
    expect(command).toContain('--disable-interactivity')
  }
})

test('wingetValidationAccepted allows only older-client 1.12.0 schema header warnings and rejects all errors or other warnings', () => {
  expect(wingetValidationAccepted({ ok: true, out: 'Manifest validation succeeded.' })).toBeTrue()
  expect(
    wingetValidationAccepted({
      ok: false,
      exitCode: -1978335192,
      out: '',
      diagnostics: [
        'Manifest validation succeeded with warnings.',
        'Manifest Warning: The schema header URL does not match the expected pattern. Value: # yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.1.12.0.schema.json Line: 1, Column: 25 File: Adea.Adea.installer.yaml',
        'Manifest Warning: The schema header URL does not match the expected pattern. Value: # yaml-language-server: $schema=https://aka.ms/winget-manifest.defaultLocale.1.12.0.schema.json Line: 1, Column: 25 File: Adea.Adea.locale.en-US.yaml',
        'Manifest Warning: The schema header URL does not match the expected pattern. Value: # yaml-language-server: $schema=https://aka.ms/winget-manifest.version.1.12.0.schema.json Line: 1, Column: 25 File: Adea.Adea.yaml',
      ].join('\r\n'),
    })
  ).toBeTrue()
  expect(
    wingetValidationAccepted({
      ok: false,
      exitCode: -1978335192,
      out: [
        'Manifest validation succeeded with warnings.',
        'Manifest Warning: Some unrelated warning. File: Adea.Adea.installer.yaml',
      ].join('\n'),
    })
  ).toBeFalse()
  expect(
    wingetValidationAccepted({
      ok: false,
      exitCode: -1978335192,
      out: [
        'Manifest validation succeeded with warnings.',
        'Manifest Warning: The schema header URL does not match the expected pattern. Value: # yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.1.12.0.schema.json Line: 1, Column: 25 File: Adea.Adea.installer.yaml',
        'Manifest Error: Invalid InstallerSha256 File: Adea.Adea.installer.yaml',
      ].join('\n'),
    })
  ).toBeFalse()
  expect(
    wingetValidationAccepted({
      ok: false,
      exitCode: -1978335192,
      out: 'Manifest validation failed.',
    })
  ).toBeFalse()
  expect(wingetValidationAccepted({ ok: false, out: '' })).toBeFalse()
})

test('validation-warning exit identity and every diagnostic line must match', () => {
  const observed = [
    'Manifest validation succeeded with warnings.',
    'Manifest Warning: The schema header URL does not match the expected pattern. Value: # yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.1.12.0.schema.json Line: 1, Column: 25 File: Adea.Adea.installer.yaml',
  ]
  const out = observed.join('\r\n')
  for (const exitCode of [-1978335192, 0x8a150028])
    expect(wingetValidationAccepted({ ok: false, exitCode, out })).toBeTrue()
  for (const exitCode of [undefined, 0, 1, -1978335191, 0x8a150029])
    expect(wingetValidationAccepted({ ok: false, exitCode, out })).toBeFalse()
  for (const diagnostic of [
    'Warning: unrelated warning',
    'Error: access denied',
    'Unexpected failure while reading manifests',
    'Manifest Warning: Some unrelated warning.',
    'Manifest Error: Invalid InstallerSha256',
  ])
    expect(
      wingetValidationAccepted({
        ok: false,
        exitCode: -1978335192,
        out: [...observed, diagnostic].join('\n'),
      })
    ).toBeFalse()
})

test('WinGet validation transport preserves the full HRESULT, not just the Bun low byte', () => {
  const marker = 'ADEA_WINGET_VALIDATE_EXIT='
  const observed = [
    'Manifest validation succeeded with warnings.',
    'Manifest Warning: The schema header URL does not match the expected pattern. Value: # yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.1.12.0.schema.json Line: 1, Column: 25 File: Adea.Adea.installer.yaml',
  ].join('\r\n')
  const stdout = `${observed}\r\n${marker}-1978335192\r\n`
  for (const status of [40, -1978335192, 0x8a150028]) {
    const decoded = parseWingetValidationExit(stdout, status)
    expect(decoded).toEqual({ exitCode: -1978335192, stdout: observed.replaceAll('\r\n', '\n') })
    expect(
      wingetValidationAccepted({ ok: false, out: decoded!.stdout, exitCode: decoded!.exitCode })
    ).toBeTrue()
  }
  for (const status of [null, 0, 1, 41])
    expect(parseWingetValidationExit(stdout, status)).toBeUndefined()
  for (const malformed of [
    observed,
    `${stdout}${marker}-1978335192\r\n`,
    `${observed}\n${marker}--1978335192\n`,
    `${observed}\n${marker}4294967296\n`,
    `${stdout}Error: extra output after the marker\n`,
    `${observed}\n ${marker}-1978335192\n`,
    `${observed}\n${marker}-1978335192 \n`,
  ])
    expect(parseWingetValidationExit(malformed, 40)).toBeUndefined()
  expect(parseWingetValidationExit(stdout, 40, marker + '-1978335192')).toBeUndefined()
  // A real native exit of 40 collides with the truncated HRESULT but is not a warning.
  const other = parseWingetValidationExit(`${observed}\n${marker}40\n`, 40)
  expect(other?.exitCode).toBe(40)
  expect(
    wingetValidationAccepted({ ok: false, out: other!.stdout, exitCode: other!.exitCode })
  ).toBeFalse()
  expect(parseWingetValidationExit(`Manifest validation succeeded.\r\n${marker}0\r\n`, 0)).toEqual({
    exitCode: 0,
    stdout: 'Manifest validation succeeded.',
  })
})

function buildSyntheticStandalonePe(
  setup: Buffer,
  metadata: Buffer,
  archive: Buffer,
  marker = 'ADEA-WIN-SETUP01'
): Buffer {
  const payload = Buffer.concat([Buffer.from(marker), setup, metadata, archive])
  const peOffset = 0x80
  const optionalSize = 0xf0
  const sectionHeaderOffset = peOffset + 24 + optionalSize
  const payloadOffset = 0x200
  const buf = Buffer.alloc(payloadOffset + payload.length)
  buf.write('MZ', 0, 'utf8')
  buf.writeUInt32LE(peOffset, 60)
  buf.write('PE\0\0', peOffset, 'utf8')
  buf.writeUInt16LE(1, peOffset + 6)
  buf.writeUInt16LE(optionalSize, peOffset + 20)
  buf.write('.afsetup', sectionHeaderOffset, 'utf8')
  buf.writeUInt32LE(payload.length, sectionHeaderOffset + 8)
  buf.writeUInt32LE(payloadOffset, sectionHeaderOffset + 20)
  payload.copy(buf, payloadOffset)
  return buf
}

test('extractStandalonePayload recovers byte-exact Setup, metadata and archive from .afsetup PE section', () => {
  const setup = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(80, 0x41)])
  const metadata = Buffer.from(
    '{\n  "identifier": "dev.adea.desktop",\n  "name": "Adea",\n  "channel": "stable"\n}\n'
  )
  const archive = Buffer.from('verified-tar-zst-payload-bytes')
  const archiveSha = createHash('sha256').update(archive).digest('hex')
  const pe = buildSyntheticStandalonePe(setup, metadata, archive)

  const extracted = extractStandalonePayload(pe, archive.length, archiveSha)
  expect(extracted.setup.equals(setup)).toBeTrue()
  expect(extracted.metadata.equals(metadata)).toBeTrue()
  expect(extracted.archive.equals(archive)).toBeTrue()

  expect(() => extractStandalonePayload(pe, archive.length, '0'.repeat(64))).toThrow(
    'Extracted archive SHA-256'
  )
  expect(() =>
    extractStandalonePayload(
      buildSyntheticStandalonePe(setup, metadata, archive, 'WRONG-MARKER-000'),
      archive.length,
      archiveSha
    )
  ).toThrow('Unexpected .afsetup payload marker')
  expect(() =>
    extractStandalonePayload(
      buildSyntheticStandalonePe(Buffer.alloc(80, 0x42), metadata, archive),
      archive.length,
      archiveSha
    )
  ).toThrow('not a Windows PE executable')
})

for (const scenario of ['admission', 'restoration'] as const) {
  test(`fixture scratch is removed after policy ${scenario} failure`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'windows-fixture-cleanup-'))
    const savedTemp = process.env.TEMP
    const savedTmpdir = process.env.TMPDIR
    const calls: string[] = []
    try {
      process.env.TEMP = dir
      process.env.TMPDIR = dir
      const files = {} as Parameters<typeof rehearseBootstrapUpgrade>[1]
      await expect(
        rehearseBootstrapUpgrade(plan, files, (script) => {
          calls.push(script)
          if (script.includes("GetValue('ModRiskFileTypes')"))
            return { ok: scenario !== 'admission', out: '.zip' }
          if (script.includes('Invoke-WebRequest')) return { ok: false, out: 'download refused' }
          if (script.includes("ModRiskFileTypes -Value '.zip'"))
            throw new Error('fixture restore failed')
          throw new Error('Unexpected observer command: ' + script)
        })
      ).rejects.toThrow(
        scenario === 'admission'
          ? 'Cannot let WinGet start an unsigned installer'
          : 'Could not download'
      )
      expect(calls).toHaveLength(scenario === 'admission' ? 1 : 3)
      expect(readdirSync(dir)).toEqual([])
    } finally {
      if (savedTemp === undefined) delete process.env.TEMP
      else process.env.TEMP = savedTemp
      if (savedTmpdir === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = savedTmpdir
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

// Exercise the actual observer with a stateful PowerShell double. No OS commands run.
function rehearsal(
  failure = '',
  windows = allGood.windows,
  savedPolicy = '',
  previous: Parameters<typeof observe>[2] | null = {
    scoopManifest: 'older',
    wingetDir: 'previous',
    tag: 'v0.166.0',
  }
) {
  const events: string[] = []
  const setups: string[] = []
  const policy: string[] = []
  let phase = 'fresh'
  let removed = false
  const seen = observe(
    plan,
    { scoopManifest: 'bucket', wingetDir: 'target' },
    previous ?? undefined,
    (script) => {
      function result(check: string, out = '') {
        const event = phase + ':' + check
        events.push(event)
        return { ok: event !== failure, out }
      }
      if (script.includes('Win32_OperatingSystem')) {
        expect(script).toContain('$os.ProductType')
        return result('host', JSON.stringify(windows))
      }
      if (script.includes('ModRiskFileTypes')) {
        policy.push(script)
        return result(policy.length === 1 ? 'allow' : 'restore', savedPolicy)
      }
      if (script.includes('ELECTROBUN_INSTALLER_UI_AUTOCLOSE')) {
        phase = 'setup' + setups.push(/v\d[\d.]+\d/.exec(script)![0])
        removed = false
        return result('run')
      }
      if (script.includes('Stop-Process') && !script.includes('Start-Process'))
        return result('close')
      if (script.includes('Get-Process') && !script.includes('Start-Process')) return result('open')
      if (script.startsWith('winget validate ')) {
        if (script.includes("'previous'")) phase = 'previous'
        return result('validate')
      }
      if (script.startsWith('winget install ')) {
        if (script.includes("'previous'")) phase = 'previous'
        else if (phase === 'previous') phase = 'upgraded'
        removed = false
        return result('install')
      }
      if (script.startsWith('winget list ')) return result('list')
      if (script.startsWith('winget uninstall ')) {
        removed = true
        return result('uninstall')
      }
      if (script.includes('Resources\\version.json'))
        return result('bundleVersion', phase === 'previous' ? '0.166.0' : '0.167.0')
      if (script.includes('DisplayVersion')) {
        if (removed)
          return result(
            'registration',
            failure === 'leftover entry' && phase === 'upgraded' ? '0.167.0' : 'absent'
          )
        return result('version', phase === 'previous' ? '0.166.0' : '0.167.0')
      }
      if (script.startsWith('Test-Path -LiteralPath'))
        return result(
          'path',
          failure === 'leftover files' && phase === 'upgraded' ? 'True' : 'False'
        )
      if (script.includes('Start-Process')) {
        expect(script).toContain('-PassThru -ErrorAction Stop')
        expect(script).toContain('MainWindowHandle')
        expect(script).toContain('ADEA_SHELL_PORT')
        expect(script).toContain('updaterWrites')
        return result('launch')
      }
      if (script.includes('qualification-sentinel'))
        return result(script.includes('Set-Content') ? 'seed' : 'profile')
      if (script.includes('.package-manager') && !script.includes('scoop')) return result('owner')
      if (script.includes('Get-AuthenticodeSignature')) return result('signature', 'NotSigned')
      if (script.includes('scoop') || script.startsWith('winget ')) return { ok: true, out: '' }
      throw new Error('Unexpected observer command: ' + script)
    }
  )
  return { seen, events, policy, setups, receipt: wingetReceipt(plan, seen) }
}

test('the native observer checks ownership and launch at the correct install phases', () => {
  const { events, receipt } = rehearsal()
  expect(wingetPassed(receipt)).toBeTrue()
  expect(events).toEqual([
    'fresh:host',
    'fresh:allow',
    'fresh:validate',
    'fresh:install',
    'fresh:version',
    'fresh:list',
    'fresh:bundleVersion',
    'fresh:owner',
    'fresh:launch',
    'fresh:uninstall',
    'fresh:registration',
    'fresh:path',
    'previous:validate',
    'previous:install',
    'previous:version',
    'previous:list',
    'previous:bundleVersion',
    'previous:owner',
    'previous:seed',
    'upgraded:install',
    'upgraded:version',
    'upgraded:list',
    'upgraded:bundleVersion',
    'upgraded:owner',
    'upgraded:launch',
    'upgraded:profile',
    'upgraded:uninstall',
    'upgraded:registration',
    'upgraded:path',
    'upgraded:restore',
    'upgraded:signature',
    'setup1:run',
    'setup1:open',
    'setup2:run',
    'setup2:version',
    'setup2:uninstall',
    'setup2:registration',
    'setup2:path',
  ])
})

test('Setup is run over an Adea that is still open, and a failure says whether closing it helps', () => {
  const good = rehearsal()
  expect(good.setups).toEqual(['v0.166.0', 'v0.167.0'])
  expect(good.seen.setup).toEqual({ overOpenApp: true, uninstall: true })
  // Without an older release it runs over itself.
  expect(rehearsal('', allGood.windows, '', null).setups).toEqual(['v0.167.0', 'v0.167.0'])

  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const refused = rehearsal('setup2:run')
    expect(refused.seen.setup).toEqual({ overOpenApp: false, uninstall: true })
    expect(refused.events.slice(-6)).toEqual([
      'setup2:close',
      'setup3:run',
      'setup3:version',
      'setup3:uninstall',
      'setup3:registration',
      'setup3:path',
    ])
    expect(log).toHaveBeenLastCalledWith('Setup works once Adea is closed')
  } finally {
    log.mockRestore()
  }
  // An Adea that never opened proves nothing.
  expect(rehearsal('setup1:open').seen.setup.overOpenApp).toBeFalse()
  for (const failure of ['setup1:run', 'setup2:run', 'setup2:version', 'setup2:uninstall'])
    expect(smokePassed({ ...allGood, setup: rehearsal(failure).seen.setup }), failure).toBeFalse()
})

test('the unsigned Setup may start without a prompt nobody can answer, only during the WinGet run', () => {
  const fresh = rehearsal()
  expect(fresh.policy[0]).toContain("'.exe'")
  expect(fresh.policy[1]).toStartWith('Remove-ItemProperty ')
  const kept = rehearsal('', allGood.windows, '.bat;.js')
  expect(kept.policy[1]).toContain("-Value '.bat;.js'")
  expect(() => rehearsal('fresh:allow')).toThrow('unsigned installer')
  expect(rehearsal('upgraded:launch').events).toContain('upgraded:restore')
})

test('a Server run reports whether its checks held, and still makes no passing receipt', () => {
  const server = { ...allGood.windows, productType: 3, caption: 'Microsoft Windows Server 2025' }
  const { seen, receipt } = rehearsal('', server)
  const scoop = { installed: true, shim: true, managerMarker: true, uninstalled: true }
  expect(smokePassed({ ...seen, scoop })).toBeTrue()
  expect(wingetPassed(receipt)).toBeFalse()
  expect(smokePassed({ ...seen, scoop: { ...scoop, shim: false } })).toBeFalse()
  expect(smokePassed({ ...rehearsal('upgraded:launch', server).seen, scoop })).toBeFalse()
  // Without an older release no upgrade was seen, so the run does not claim one.
  expect(smokePassed({ ...seen, scoop, winget: { ...seen.winget, upgrade: null } })).toBeFalse()
})

test('no WinGet failure can be hidden by a successful fresh install or later cleanup', () => {
  for (const [failure, field] of [
    ['fresh:validate', 'freshInstall'],
    ['fresh:list', 'freshInstall'],
    ['fresh:bundleVersion', 'freshInstall'],
    ['fresh:launch', 'launch'],
    ['fresh:uninstall', 'uninstall'],
    ['fresh:owner', 'managerOwnsUpdates'],
    ['previous:validate', 'upgrade'],
    ['previous:list', 'upgrade'],
    ['previous:owner', 'managerOwnsUpdates'],
    ['previous:version', 'upgrade'],
    ['previous:seed', 'profileRetained'],
    ['upgraded:list', 'upgrade'],
    ['upgraded:bundleVersion', 'upgrade'],
    ['upgraded:owner', 'managerOwnsUpdates'],
    ['upgraded:launch', 'launch'],
    ['upgraded:profile', 'profileRetained'],
    ['upgraded:uninstall', 'uninstall'],
    ['upgraded:registration', 'uninstall'],
    ['upgraded:path', 'uninstall'],
    ['leftover entry', 'uninstall'],
    ['leftover files', 'uninstall'],
  ] as const) {
    const { events, receipt } = rehearsal(failure)
    expect(receipt[field], failure).toBeFalse()
    expect(wingetPassed(receipt), failure).toBeFalse()
    if (failure === 'upgraded:launch') expect(events).toContain('upgraded:uninstall')
    if (failure === 'previous:owner') expect(events).toContain('previous:uninstall')
  }
})

test('Server, domain controllers and unknown hosts cannot supply client evidence', () => {
  for (const productType of [3, 2, 0]) {
    const { seen, receipt } = rehearsal('', {
      ...allGood.windows,
      productType,
      caption: 'Microsoft Windows Server 2025',
    })
    expect(receipt.host).toContain('Server 2025 build 26100')
    expect(receipt.windows11).toBeFalse()
    expect(receipt.windows10).not.toBeTrue()
    expect(wingetPassed(receipt)).toBeFalse()
    expect(scoopReceipt(plan, seen).passed).toBeFalse()
    expect(acceptReceipt('winget.json', { ...receipt, windows11: true }, tag)).toBeFalse()
  }
  const legacy = { ...wingetReceipt(plan, allGood), windows: undefined, host: 'Server 2025' }
  expect(acceptReceipt('winget.json', legacy, tag)).toBeFalse()
  const ten = rehearsal('', { ...allGood.windows, build: 19045, caption: 'Microsoft Windows 10' })
  expect(ten.receipt).toMatchObject({ windows10: true, windows11: false })
  expect(wingetPassed(ten.receipt)).toBeFalse()
  expect(rehearsal('', { ...allGood.windows, architecture: 'Arm64' }).receipt.windows11).toBeFalse()
})

test('the qualification workflow runs on the free hosted Windows runner and needs no signing input', () => {
  const workflow = readFileSync(
    join(root, '.github/workflows/windows-channel-qualification.yml'),
    'utf8'
  )
  expect(workflow).toContain('runs-on: windows-2025')
  expect(workflow).toContain('windows-channel-qualification.ts run')
  expect(workflow).toContain(`name: ${ARTIFACT_PREFIX}`)
  expect(workflow).not.toMatch(/secrets\.|WINDOWS_SIGNING|AZURE_/)
  expect(workflow).toContain('contents: read')
  expect(workflow).toContain('path: qualification/receipts/*.json')
  expect(workflow).toContain('path: qualification/diagnostics/fixture-upgrade.json')
})

/** The assets of one release that the package channels use. */
const assetNames = (name: string) =>
  [
    'macos-arm64.dmg',
    'windows-x64-Setup.exe', // The intermediate Setup ZIP is absent from the GitHub release.
    'linux-x64.deb',
    'linux-x64.AppImage',
    'macos-x64.dmg',
    'linux-arm64.deb',
    'linux-arm64.AppImage',
    'windows-x64.tar.zst',
  ].map((suffix) => `Adea-${name}-${suffix}`)

/** What the feed says about one daily release. */
const feedRelease = (name: string) => ({
  tag: name,
  channel: 'daily',
  publishedAt: '2026-12-20T00:00:00Z',
  assets: assetNames(name).map((asset) => ({ name: asset, size: 10, sha256: 'a'.repeat(64) })),
})

const scratches: string[] = []
afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test.skipIf(!hasPlanner())(
  'stage takes both receipts this run writes for an unsigned release and stages Scoop and WinGet',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'windows-channels-'))
    scratches.push(dir)
    const feed = join(dir, 'feed')
    const stableTag = 'v1.2.3'
    mkdirSync(join(feed, stableTag), { recursive: true })
    mkdirSync(join(feed, 'channels'))
    const names = assetNames(stableTag)
    const assets = names.map((name) => {
      const bytes = Buffer.from(`${name} bytes`)
      writeFileSync(join(feed, stableTag, name), bytes)
      return { name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    })
    const release = {
      tag: stableTag,
      channel: 'stable',
      publishedAt: '2026-12-20T00:00:00Z',
      assets,
    }
    writeFileSync(join(feed, stableTag, 'release.json'), JSON.stringify(release))
    writeFileSync(join(feed, 'channels/stable.json'), JSON.stringify(release))
    const sourceSha = 'd'.repeat(40)
    const run = {
      tag: stableTag,
      sourceSha,
      winget: assetOf(release, names[1]!),
      scoop: assetOf(release, `Adea-${stableTag}-windows-x64.tar.zst`),
    }
    const receipts = join(dir, 'receipts')
    mkdirSync(receipts)
    writeFileSync(join(receipts, 'scoop.json'), JSON.stringify(scoopReceipt(run, allGood)))
    writeFileSync(join(receipts, 'winget.json'), JSON.stringify(wingetReceipt(run, allGood)))
    const out = join(dir, 'out')
    const summary = await stage(
      { tag: stableTag, out, phase: 'published-stable', feed, receipts },
      {},
      async () => Response.json({ name: stableTag, protected: true, commit: { id: sourceSha } })
    )
    const row = (id: string) => summary.channels.find((r) => r.id === id)
    expect(row('scoop')?.status).toBe('staged')
    expect(row('winget')?.status).toBe('staged')
    const installer = readFileSync(
      join(out, 'winget/manifests/a/Adea/Adea/1.2.3/Adea.Adea.installer.yaml'),
      'utf8'
    )
    expect(installer).toContain('InstallerType: exe')
    expect(installer).toContain('Silent: "--package-manager=winget"')
    expect(installer).toContain(`InstallerSha256: ${run.winget.sha256.toUpperCase()}`)

    for (const [name, seen] of [
      [
        'server',
        rehearsal('', { ...allGood.windows, productType: 3, caption: 'Windows Server 2025' }).seen,
      ],
      ['missing-owner', rehearsal('previous:owner').seen],
      ['failed-relaunch', rehearsal('upgraded:launch').seen],
      ['failed-removal', rehearsal('upgraded:uninstall').seen],
    ] as const) {
      writeFileSync(join(receipts, 'winget.json'), JSON.stringify(wingetReceipt(run, seen)))
      const rejected = await stage(
        { tag: stableTag, out: join(dir, name), phase: 'published-stable', feed, receipts },
        {},
        async () => Response.json({ name: stableTag, protected: true, commit: { id: sourceSha } })
      )
      expect(rejected.channels.find((r) => r.id === 'winget')?.status, name).toBe('failed')
    }
  }
)

const scratch = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), name))
  scratches.push(dir)
  return dir
}

/** Answers each request from `answer`, records it, and restores fetch and the token afterwards. */
async function withMirror<T>(
  answer: (requested: string) => Response,
  run: (calls: { url: string; authorization: string | null }[]) => Promise<T>
): Promise<T> {
  const calls: { url: string; authorization: string | null }[] = []
  const token = process.env.WINGET_GITHUB_TOKEN
  process.env.WINGET_GITHUB_TOKEN = 'fixture-token'
  const fetched = spyOn(globalThis, 'fetch').mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const requested = input instanceof Request ? input.url : String(input)
    calls.push({ url: requested, authorization: new Headers(init?.headers).get('authorization') })
    return answer(requested)
  }) as typeof fetch)
  try {
    return await run(calls)
  } finally {
    fetched.mockRestore()
    if (token === undefined) delete process.env.WINGET_GITHUB_TOKEN
    else process.env.WINGET_GITHUB_TOKEN = token
  }
}

const listing = {
  artifacts: [
    {
      id: 1,
      name: ARTIFACT_PREFIX + tag,
      expired: false,
      created_at: '2026-12-20T01:00:00Z',
      archive_download_url: url(1),
      workflow_run: { repository_id: 7, head_repository_id: 7 },
    },
  ],
}

test('fetched receipts for this tag are kept, others dropped, and storage never sees the token', async () => {
  const dir = scratch('windows-receipts-test-')
  const files = {
    'scoop.json': scoopReceipt(plan, allGood),
    'winget.json': wingetReceipt({ ...plan, tag: 'v0.166.0' }, allGood),
  }
  for (const [name, value] of Object.entries(files))
    writeFileSync(join(dir, name), JSON.stringify(value))
  const zipped = spawnSync(
    'python3',
    ['-m', 'zipfile', '-c', 'receipts.zip', ...Object.keys(files)],
    { cwd: dir }
  )
  expect(zipped.status).toBe(0)
  const storage = 'https://storage.example.test/signed'
  await withMirror(
    (requested) =>
      requested === storage
        ? new Response(readFileSync(join(dir, 'receipts.zip')))
        : requested === url(1)
          ? new Response(null, { status: 302, headers: { location: storage } })
          : Response.json(listing),
    async (calls) => {
      const out = join(dir, 'out')
      expect(await main(['fetch-receipts', tag, out])).toBe(0)
      expect(readdirSync(out)).toEqual(['scoop.json'])
      expect(JSON.parse(readFileSync(join(out, 'scoop.json'), 'utf8'))).toEqual(files['scoop.json'])
      expect(calls.map((call) => call.authorization)).toEqual([
        'Bearer fixture-token',
        'Bearer fixture-token',
        null,
      ])
    }
  )
})

test('without an artifact, a token or a usable download, no receipts are fetched', async () => {
  const out = join(scratch('windows-receipts-test-'), 'out')
  const fetchFor = (name: string) => main(['fetch-receipts', name, out])
  await withMirror(
    () => Response.json({ artifacts: [] }),
    async () => {
      expect(await fetchFor(tag)).toBe(1)
      await expect(fetchFor('0.167.0')).rejects.toThrow('Not a release tag')
    }
  )
  await withMirror(
    (requested) => (requested === url(1) ? new Response('zip') : Response.json(listing)),
    async (calls) => {
      await expect(fetchFor(tag)).rejects.toThrow('No artifact download location')
      delete process.env.WINGET_GITHUB_TOKEN
      const asked = calls.length
      expect(await fetchFor(tag)).toBe(1)
      expect(calls).toHaveLength(asked)
    }
  )
  await withMirror(
    () => new Response(null, { status: 503 }),
    async () => {
      await expect(fetchFor(tag)).rejects.toThrow('returned 503')
    }
  )
})

test('an unknown command answers with the usage', async () => {
  expect(await main([])).toBe(2)
  expect(await main(['plan', tag])).toBe(2)
})

test.skipIf(!hasPlanner())(
  'a plan writes both package managers’ files for the release and the one before it',
  async () => {
    const out = scratch('windows-plan-test-')
    await withMirror(
      (requested) => {
        if (requested.endsWith('/channels/daily.json')) return Response.json({ tag })
        if (requested.endsWith('/index.json'))
          return Response.json({ releases: [{ tag }, { tag: 'v0.166.0' }] })
        const name = /\/(v[0-9.]+)\/release\.json$/.exec(requested)?.[1]
        return Response.json(name ? feedRelease(name) : { commit: { id: 'd'.repeat(40) } })
      },
      async () => {
        expect(await main(['plan', 'daily', out])).toBe(0)
      }
    )
    expect(readFileSync(join(out, 'tag.txt'), 'utf8')).toBe(tag)
    expect(readdirSync(join(out, 'manifests')).toSorted()).toEqual(['v0.166.0', tag])
  }
)

test.skipIf(!hasPlanner())(
  'a missing source commit blocks both manifests until a retry resolves the tag',
  async () => {
    const out = scratch('windows-plan-test-')
    let resolved = false
    await withMirror(
      (requested) => {
        if (requested.endsWith('/release.json')) return Response.json(feedRelease(tag))
        if (requested.endsWith('/index.json')) return Response.json({ releases: [] })
        return Response.json(resolved ? { commit: { id: 'd'.repeat(40) } } : {})
      },
      async () => {
        await expect(main(['plan', tag, out])).rejects.toThrow(`No source commit for ${tag}`)
        expect(readdirSync(out)).not.toContain('manifests')
        resolved = true
        expect(await main(['plan', tag, out])).toBe(0)
        expect(readdirSync(join(out, 'manifests', tag)).toSorted()).toEqual(['bucket', 'manifests'])
      }
    )
  }
)

test.skipIf(!hasPlanner())(
  'a mismatched previous release leaves only the current install plan',
  async () => {
    const out = scratch('windows-plan-test-')
    const previous = 'v0.166.0'
    await withMirror(
      (requested) =>
        requested.endsWith('/release.json')
          ? Response.json(feedRelease(tag))
          : Response.json({ commit: { id: 'd'.repeat(40) } }),
      async (calls) => {
        const printed = spyOn(console, 'log')
        try {
          expect(await main(['plan', tag, out, '--previous', previous])).toBe(0)
          expect(JSON.parse(printed.mock.calls.at(-1)![0])).toMatchObject({ tag, previous: null })
        } finally {
          printed.mockRestore()
        }
        expect(calls.some((call) => call.url.endsWith(`/${previous}/release.json`))).toBeTrue()
        expect(readdirSync(join(out, 'manifests'))).toEqual([tag])
      }
    )
  }
)

test.skipIf(!hasPlanner())(
  'refuse a missing, invalid, same or newer explicit Windows predecessor before planning',
  async () => {
    for (const older of [[], ['daily'], [tag], ['v0.168.0']]) {
      const out = scratch('windows-plan-test-')
      await expect(main(['plan', tag, out, '--previous', ...older])).rejects.toThrow(
        'Expected --previous to name a release older than'
      )
      expect(readdirSync(out)).toEqual([])
    }
  }
)

test('fixture diagnostics only match the known symptom and never infer the cause', () => {
  const matches = observeFixtureRepro(
    {
      ok: false,
      out: '',
      diagnostics: 'Starting package install\r\nInstaller failed with exit code: 1\r\n',
    },
    true
  )
  expect(matches).toMatchObject({
    attempted: true,
    matchingPriorSymptom: true,
    installerExit1Reported: true,
    appStillOpen: true,
    cause: 'unclassified',
    reproducedOpenAppFailure: false,
  })
  for (const out of [
    'Installer hash does not match',
    'Manifest validation failed',
    'Download failed',
    'Installer failed with exit code: 1603',
    'Installer failed with exit code: 10',
    'process failed with exit code: 1',
  ]) {
    expect(observeFixtureRepro({ ok: false, out }, true)).toMatchObject({
      matchingPriorSymptom: false,
      reproducedOpenAppFailure: false,
      cause: 'unclassified',
    })
  }
  expect(
    observeFixtureRepro({ ok: false, out: 'Installer failed with exit code: 1' }, false)
      .matchingPriorSymptom
  ).toBeFalse()
  expect(
    observeFixtureRepro({ ok: true, out: 'Installer failed with exit code: 1' }, true)
      .matchingPriorSymptom
  ).toBeFalse()
  expect(observeFixtureRepro(undefined, false).attempted).toBeFalse()
})

test.skipIf(!hasPlanner())(
  'fixture throw or result never suppresses ordinary receipts or changes qualification status',
  async () => {
    const native = await import('./windows-channel-native.ts')
    const observed = spyOn(native, 'observe')
    const fixture = spyOn(native, 'rehearseBootstrapUpgrade')
    const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    try {
      for (const ordinaryPass of [true, false]) {
        for (const fixtureThrows of [true, false]) {
          const out = scratch('windows-fixture-observer-')
          const seen = structuredClone(allGood)
          seen.winget.upgrade = ordinaryPass
          observed.mockReturnValue(seen)
          const result = {
            mode: 'isolated-fixture',
            reproducedOpenAppFailure: false,
            reproObservation: observeFixtureRepro({ ok: false, out: 'hash mismatch' }, true),
          } as Awaited<ReturnType<typeof native.rehearseBootstrapUpgrade>>
          fixture.mockImplementation(async () => {
            // Ordinary receipts must already exist before optional fixture work begins.
            expect(readdirSync(join(out, 'receipts')).toSorted()).toEqual([
              'scoop.json',
              'winget.json',
            ])
            if (fixtureThrows) throw new Error('fixture compile failed')
            return result
          })
          await withMirror(
            (requested) => {
              const release = /\/(v[0-9.]+)\/release\.json$/.exec(requested)?.[1]
              if (release) return Response.json(feedRelease(release))
              if (requested.endsWith('/index.json'))
                return Response.json({ releases: [{ tag: 'v0.166.0' }] })
              return Response.json({ commit: { id: 'd'.repeat(40) } })
            },
            async () => {
              expect(await main(['run', tag, out, '--fixture-upgrade'])).toBe(ordinaryPass ? 0 : 1)
              expect(readdirSync(join(out, 'receipts')).toSorted()).toEqual([
                'scoop.json',
                'winget.json',
              ])
              const scoop = JSON.parse(readFileSync(join(out, 'receipts/scoop.json'), 'utf8'))
              const winget = JSON.parse(readFileSync(join(out, 'receipts/winget.json'), 'utf8'))
              expect(scoop.passed).toBeTrue()
              expect(wingetPassed(winget)).toBe(ordinaryPass)
              const diagnostic = JSON.parse(
                readFileSync(join(out, 'diagnostics/fixture-upgrade.json'), 'utf8')
              )
              expect(diagnostic).toEqual(
                fixtureThrows
                  ? { status: 'error', message: 'fixture compile failed' }
                  : { status: 'completed', result }
              )
            }
          )
        }
      }
      expect(observed).toHaveBeenCalledTimes(4)
      expect(fixture).toHaveBeenCalledTimes(4)
    } finally {
      Object.defineProperty(process, 'platform', savedPlatform)
      observed.mockRestore()
      fixture.mockRestore()
    }
  }
)

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/**
 * The upgrade rehearsal with its Windows parts replaced: a compiler that writes a known file, and
 * PowerShell answers by script. `failure` names the one step that fails.
 */
async function bootstrapRehearsal(failure = '') {
  const temp = scratch('windows-bootstrap-test-')
  const archive = Buffer.from('verified-tar-zst-payload-bytes')
  const setupExe = buildSyntheticStandalonePe(
    Buffer.concat([Buffer.from('MZ'), Buffer.alloc(80, 0x41)]),
    Buffer.from('{"identifier":"dev.adea.desktop","name":"Adea"}\n'),
    archive
  )
  const release = {
    tag,
    winget: { ...exe, sha256: failure === 'digest' ? '0'.repeat(64) : digest(setupExe) },
    scoop: { ...zst, size: archive.length, sha256: digest(archive) },
  }
  const compiler = join(temp, 'gcc')
  writeFileSync(
    compiler,
    `#!/bin/sh
[ "$1" = --version ] && exit 0
[ '${failure}' = compile ] && { echo 'no such header' >&2; exit 1; }
for output; do :; done
grep -q close_open_app bootstrap.c && cat setup.bin metadata.bin archive.bin > "$output"
`
  )
  chmodSync(compiler, 0o755)

  const steps: string[] = []
  const manifests: string[] = []
  let work = ''
  let installed = ''
  // The published Setup cannot replace an open Adea, so its own install is the one that fails.
  const answer = (step: string, out = '') => {
    steps.push(step)
    return { ok: step !== failure && step !== 'repro', out }
  }
  const run = (script: string) => {
    if (script.includes('ModRiskFileTypes'))
      return answer(script.includes('New-Item') ? 'allow' : 'restore')
    if (script.includes('Invoke-WebRequest') && !script.includes('Start-Process')) {
      writeFileSync(join(temp, exe.name), setupExe)
      return answer('download')
    }
    const manifest = /--manifest '([^']+)'/.exec(script)?.[1]
    if (script.startsWith('winget validate ')) {
      work = dirname(manifest!)
      manifests.push(readFileSync(join(manifest!, 'Adea.Adea.installer.yaml'), 'utf8'))
      return answer('validate')
    }
    if (script.startsWith('winget install ')) {
      installed = manifest === 'target' ? 'base' : manifest!.includes('repro') ? 'repro' : 'fixture'
      return answer(installed)
    }
    if (script.startsWith('winget list ')) return answer('list')
    if (script.startsWith('winget uninstall ')) {
      installed = ''
      return answer('uninstall')
    }
    if (script.includes('version.json')) return answer('bundleVersion')
    if (script.includes('DisplayVersion'))
      return answer('version', installed ? '0.167.0' : 'absent')
    if (script.startsWith('Test-Path -LiteralPath')) return answer('path', 'False')
    if (script.includes('Start-Process')) return answer('launch')
    if (script.includes('Set-Content')) return answer('seed')
    if (script.includes('qualification-sentinel')) return answer('profile')
    if (script.includes('.package-manager')) return answer('owner')
    if (script.includes('.Count -gt 0')) return answer('still open')
    throw new Error('Unexpected rehearsal command: ' + script)
  }

  const saved = { PATH: process.env.PATH, TEMP: process.env.TEMP }
  process.env.PATH = temp + delimiter + saved.PATH
  process.env.TEMP = temp
  try {
    const result = await rehearseBootstrapUpgrade(
      release,
      { scoopManifest: 'bucket', wingetDir: 'target' },
      run
    ).catch((error: Error) => error.message)
    return { result, steps, manifests, release, work }
  } finally {
    process.env.PATH = saved.PATH
    if (saved.TEMP === undefined) delete process.env.TEMP
    else process.env.TEMP = saved.TEMP
  }
}

test.skipIf(!hasPlanner() || process.platform === 'win32')(
  'the bootstrap rehearsal upgrades over an open Adea and reports what it saw',
  async () => {
    const { result, steps, manifests, release, work } = await bootstrapRehearsal()
    expect(result).toEqual({
      mode: 'isolated-fixture',
      baseTag: tag,
      reproVersion: '0.167.1',
      fixtureVersion: '0.167.2',
      reproducedOpenAppFailure: false,
      reproObservation: observeFixtureRepro({ ok: false, out: '' }, true),
      manifestValidated: true,
      closedOpenAppUpgrade: true,
      versionReported: true,
      profileRetained: true,
      managerOwnsUpdates: true,
      launch: true,
      uninstall: true,
    })
    expect(steps).toEqual([
      'allow',
      'download',
      'validate',
      'validate',
      'base',
      'seed',
      'repro',
      'still open',
      'fixture',
      'version',
      'list',
      'bundleVersion',
      'owner',
      'profile',
      'launch',
      'uninstall',
      'version',
      'path',
      'restore',
    ])
    // The first manifest offers the published Setup, the second the one just compiled, served here.
    const [published, compiled] = manifests
    expect(published).toContain('PackageVersion: "0.167.1"')
    expect(published).toContain(`https://adea.dev/releases/adea/${tag}/${exe.name}`)
    expect(published).toContain(`InstallerSha256: ${release.winget.sha256.toUpperCase()}`)
    expect(compiled).toContain('PackageVersion: "0.167.2"')
    expect(compiled).toMatch(/InstallerUrl: "http:\/\/127\.0\.0\.1:\d+\/Adea-v0\.167\.2-/)
    expect(compiled).not.toContain(release.winget.sha256.toUpperCase())
    expect(existsSync(work)).toBeFalse()
  }
)

test.skipIf(!hasPlanner() || process.platform === 'win32')(
  'a rehearsal step that fails is reported, and the installer policy is always restored',
  async () => {
    for (const [failure, message] of [
      ['download', `Could not download ${exe.name}`],
      ['digest', `Downloaded ${exe.name} SHA-256 mismatch`],
      ['compile', 'Fixture bootstrap compile failed: no such header'],
    ] as const) {
      const { result, steps } = await bootstrapRehearsal(failure)
      expect(result, failure).toStartWith(message)
      expect(steps, failure).toEqual(['allow', 'download', 'restore'])
    }
    // Adea that never opened leaves nothing to upgrade over, so no upgrade is tried or claimed.
    const closed = await bootstrapRehearsal('seed')
    expect(closed.steps).not.toContain('fixture')
    expect(closed.result).toMatchObject({
      reproObservation: { attempted: false },
      closedOpenAppUpgrade: false,
      launch: false,
      uninstall: true,
    })
    for (const [failure, field] of [
      ['validate', 'manifestValidated'],
      ['fixture', 'closedOpenAppUpgrade'],
      ['bundleVersion', 'versionReported'],
      ['profile', 'profileRetained'],
      ['owner', 'managerOwnsUpdates'],
      ['launch', 'launch'],
      ['uninstall', 'uninstall'],
    ] as const) {
      const { result, steps } = await bootstrapRehearsal(failure)
      expect(result, failure).toMatchObject({ [field]: false })
      expect(steps.at(-1), failure).toBe('restore')
    }
  }
)
