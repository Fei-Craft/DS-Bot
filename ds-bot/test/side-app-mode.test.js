import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RAIL_WIDTH, frameLayout, sideAppFrame } from '../src/client/frame-layout.js'
import { panelMinWidthOf } from '../src/client/side-apps.js'
import {
  DEFAULT_SIDE_APP_MODE, SIDE_APP_MODES, WORKBENCH_CHAT, drawnMode, modeOf, modeValue, readGeometry, sideAppModeOf, writeGeometry,
} from '../src/client/side-app-mode.js'

const details = (yielded = false) => ({ view: 'details', yielded })
const at = (viewport, { sidebarWidth = 280, pref = 'open', drawer = false, panel = details(), mode, chatWidth, fixedColumn } = {}) =>
  sideAppFrame({ viewport, sidebarWidth, pref, drawer, panel, mode, chatWidth, fixedColumn })

test('a stored layout names a mode only when it is one of the five', () => {
  assert.deepEqual(SIDE_APP_MODES, ['sidebar', 'drawer', 'workbench', 'fullscreen', 'window'])
  assert.equal(modeValue('workbench'), 'workbench')
  assert.equal(modeValue('floating'), null)
  assert.equal(modeValue(undefined), null)
  assert.equal(modeOf('nonsense'), DEFAULT_SIDE_APP_MODE)
})

test('a chat\'s own layout wins over the team\'s, and the sidebar is the fallback', () => {
  const prefs = { sideAppLayout: 'workbench' }
  assert.equal(sideAppModeOf(prefs, { sideAppLayout: 'drawer' }), 'drawer')
  assert.equal(sideAppModeOf(prefs, { sideAppLayout: 'floating' }), 'workbench')
  assert.equal(sideAppModeOf(prefs, {}), 'workbench')
  assert.equal(sideAppModeOf({}, { sideAppLayout: null }), 'sidebar')
  assert.equal(sideAppModeOf(undefined, undefined), 'sidebar')
})

test('a separate window draws as the sidebar until its own window exists', () => {
  assert.equal(drawnMode('window'), 'sidebar')
  assert.equal(drawnMode('workbench'), 'workbench')
  assert.equal(drawnMode('floating'), 'sidebar')
})

test('the sidebar and a closed panel keep the existing answer', () => {
  assert.deepEqual(at(1440, { mode: 'sidebar' }), frameLayout({ viewport: 1440, sidebarWidth: 280, pref: 'open', drawer: false, panel: details() }))
  assert.deepEqual(at(1440, { mode: 'workbench', panel: null }), frameLayout({ viewport: 1440, sidebarWidth: 280, pref: 'open', drawer: false, panel: null }))
})

test('a drawer covers the conversation whatever the chat needs', () => {
  // 1440 - 280 = 1160 of room, far more than the details minimum.
  assert.equal(at(1440, { mode: 'drawer' }).panel, 'drawer')
  assert.equal(at(1440, { mode: 'drawer', pref: 'hidden' }).panel, 'drawer')
  // A window narrower than the panel's minimum covers everything.
  assert.equal(at(280 + panelMinWidthOf('details') - 1, { mode: 'drawer' }).panel, 'overlay')
  // A phone always covers.
  assert.equal(at(700, { mode: 'drawer' }).panel, 'overlay')
})

test('the workbench keeps the conversation beside the panel', () => {
  const wide = at(1440, { mode: 'workbench' })
  assert.equal(wide.panel, 'workbench')
  assert.equal(wide.chat, WORKBENCH_CHAT.initial)
  assert.equal(wide.left, 'open')
  // A dragged conversation width stays inside its range.
  assert.equal(at(1440, { mode: 'workbench', chatWidth: 900 }).chat, WORKBENCH_CHAT.max)
  assert.equal(at(1440, { mode: 'workbench', chatWidth: 100 }).chat, WORKBENCH_CHAT.min)
  // Too narrow with the column open: the column goes to the rail first.
  const need = panelMinWidthOf('details')
  const tight = at(280 + need + WORKBENCH_CHAT.min - 1, { mode: 'workbench' })
  assert.equal(tight.panel, 'workbench')
  assert.equal(tight.left, 'rail')
  assert.equal(tight.column, RAIL_WIDTH)
  // Narrower still: it covers.
  assert.equal(at(RAIL_WIDTH + need + WORKBENCH_CHAT.min - 1, { mode: 'workbench' }).panel, 'overlay')
  assert.equal(at(700, { mode: 'workbench' }).panel, 'overlay')
})

test('the Classic grid column stays fixed when laying out the workbench', () => {
  const classic = { mode: 'workbench', fixedColumn: 280 }
  const wide = at(1440, classic)
  assert.equal(wide.panel, 'workbench')
  assert.equal(wide.column, 280)
  assert.equal(wide.room, 1160)
  assert.equal(at(1000, classic).panel, 'overlay', 'the Classic column cannot shrink to the team avatar rail')
  assert.equal(at(1000, { ...classic, fixedColumn: 0 }).panel, 'workbench', 'a hidden column leaves the whole window')
  assert.equal(at(768, { ...classic, fixedColumn: 0 }).panel, 'overlay')
})

test('a full screen takes the window in every width', () => {
  assert.equal(at(1440, { mode: 'fullscreen' }).panel, 'fullscreen')
  assert.equal(at(600, { mode: 'fullscreen' }).panel, 'fullscreen')
  assert.equal(at(390, { mode: 'fullscreen' }).panel, 'fullscreen')
})

test('a saved size is read back inside its range, and a missing one stays missing', () => {
  const store = new Map()
  const storage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) }
  assert.equal(readGeometry('ds-bot:drawer-width', null, [240, 4096], storage), null)
  writeGeometry('ds-bot:drawer-width', 520.4, storage)
  assert.equal(readGeometry('ds-bot:drawer-width', null, [240, 4096], storage), 520)
  writeGeometry('ds-bot:workbench-chat', 5000, storage)
  assert.equal(readGeometry('ds-bot:workbench-chat', WORKBENCH_CHAT.initial, [WORKBENCH_CHAT.min, WORKBENCH_CHAT.max], storage), WORKBENCH_CHAT.max)
})
