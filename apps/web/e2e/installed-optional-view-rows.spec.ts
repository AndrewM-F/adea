// #536 rehearsal of the installed-app optional-view rows against the web build.
//
// `scripts/installed-app/installed-app-optional-view-rows.ts` is written for the installed application's own
// origin. Here the same rows run against the served web client with an empty signed-out
// workspace API, so a broken row or a product regression shows up before the packaged run.
// This is not installed-artifact evidence: no native shell, WebView profile or shell network
// is involved. The artifact lands in artifacts/installed-optional-view-rehearsal/.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { expect, test } from './support/fixtures'

import {
  INSTALLED_APP_OPTIONAL_VIEW_ROW_IDS,
  runInstalledAppOptionalViewRows,
} from '../../../scripts/installed-app/installed-app-optional-view-rows'
import { serveEmptyWorkspaceApi } from './helpers/empty-workspace-api'

test('the optional-view rows pass against the served web client', async ({ baseURL }) => {
  test.setTimeout(240_000)
  const directory = resolve('artifacts/installed-optional-view-rehearsal')
  mkdirSync(directory, { recursive: true })
  const rows = await runInstalledAppOptionalViewRows(`${baseURL}/`, directory, {
    prepareContext: (context) => serveEmptyWorkspaceApi(context),
  })
  writeFileSync(
    join(directory, 'rows.json'),
    `${JSON.stringify({ origin: baseURL, surface: 'web-build-rehearsal', rows }, null, 2)}\n`
  )
  expect(rows.map((entry) => entry.id)).toEqual([...INSTALLED_APP_OPTIONAL_VIEW_ROW_IDS])
  expect(rows.filter((entry) => entry.status !== 'pass')).toEqual([])
})
