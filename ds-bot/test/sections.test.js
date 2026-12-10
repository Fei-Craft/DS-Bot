import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles } = await build({
  stdin: {
    contents: "export { ContextMenu } from './src/client/context-menu.js'\nexport { SIDEBAR_CSS, TeamSidebar } from './src/client/sidebar.js'\nexport { SHELL_CSS } from './src/client/styles.js'\nexport { SPRING_SLIDE } from './src/client/motion.js'",
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  Fragment: Symbol('Fragment'),
  useEffect() {},
  useLayoutEffect() {},
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useMemo: make => make(),
  useRef: current => ({ current }),
  useId: () => 'id',
}
const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
  window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
  document: { body: {}, documentElement: { hasAttribute: () => false }, addEventListener() {}, removeEventListener() {} },
})
const { ContextMenu, SHELL_CSS, SIDEBAR_CSS, SPRING_SLIDE, TeamSidebar } = mod.exports

function start(saved) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-sections-'))
  if (saved !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(saved))
  const ctx = fakeContext()
  let sessions = 0
  Object.assign(ctx, {
    workspaceRegistry: {
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const tool = name => rt.teamTools.find(entry => entry.name === name)
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { call, tool, stop, home }
}

const baseTeam = () => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
    writer: { id: 'writer', sessionId: 'writer', name: 'Writer', role: 'Copy', instructions: '', createdAt: 2 },
    editor: { id: 'editor', sessionId: 'editor', name: 'Editor', role: 'Video', instructions: '', createdAt: 3 },
  },
  rooms: {
    r1: { id: 'r1', sessionId: 'r1', name: 'Video Room', named: true, members: ['chief', 'writer', 'editor'], admin: 'chief', mode: 'admin', notice: '', createdAt: 4 },
  },
})

test('sections can be created, renamed, colored, collapsed, reordered, and ungrouped without deleting Bots', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)

  const created = await call('section-save', { name: '短视频矩阵', color: 'orange', items: ['writer', 'r1'] })
  assert.equal(created.ok, true)
  const sec1 = created.value
  assert.equal(sec1.name, '短视频矩阵')
  assert.equal(sec1.color, 'orange')

  const created2 = await call('section-save', { name: '私域运营', color: 'green', items: ['editor'] })
  assert.equal(created2.ok, true)
  const sec2 = created2.value

  let state = (await call('state', {})).value
  assert.deepEqual(state.sections.map(s => s.name), ['短视频矩阵', '私域运营'])
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, sec1.id)
  assert.equal(state.rooms.find(r => r.id === 'r1').sectionId, sec1.id)
  assert.equal(state.bots.find(b => b.id === 'editor').sectionId, sec2.id)

  // Duplicate section name is refused
  const clash = await call('section-save', { id: sec2.id, name: '短视频矩阵' })
  assert.equal(clash.ok, false)

  // Collapse, rename, and clear color
  const updated = await call('section-save', { id: sec1.id, name: '短视频组', collapsed: true, color: null })
  assert.equal(updated.ok, true)
  assert.equal(updated.value.name, '短视频组')
  assert.equal(updated.value.collapsed, true)
  assert.equal(updated.value.color, undefined)

  // Reorder sections
  const reordered = await call('section-order', { ids: [sec2.id, sec1.id] })
  assert.equal(reordered.ok, true)
  assert.deepEqual(reordered.value.sections.map(s => s.id), [sec2.id, sec1.id])

  // Move via set-flags
  await call('set-flags', { id: 'writer', sectionId: sec2.id })
  state = (await call('state', {})).value
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, sec2.id)

  // Ungrouping a section keeps all Bots and rooms and clears their sectionId
  const del = await call('section-delete', { id: sec2.id })
  assert.equal(del.ok, true)
  assert.deepEqual(del.value.sections.map(s => s.id), [sec1.id])
  assert.equal(del.value.bots.find(b => b.id === 'writer').sectionId, undefined)
  assert.equal(del.value.bots.find(b => b.id === 'editor').sectionId, undefined)
})

test('a fold reply can include the matching section and roster revision', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)
  const { value: { id } } = await call('section-save', { name: 'Work' })
  const first = (await call('section-save', { id, collapsed: true, withRevision: true })).value
  const latest = (await call('section-save', { id, collapsed: false, withRevision: true })).value
  const state = (await call('state', {})).value
  assert.equal(first.section.collapsed, true)
  assert.ok(first.revision < latest.revision)
  assert.deepEqual(latest, { section: state.sections[0], revision: state.revision })
  assert.equal(latest.section.collapsed, undefined)
})

test('a rejected section update leaves its name, color, and collapsed state unchanged', async (t) => {
  const { call, stop, home } = start(baseTeam())
  t.after(stop)

  const { value: section } = await call('section-save', { name: 'Video', color: 'orange' })
  const rejected = await call('section-save', {
    id: section.id, name: 'Publishing', collapsed: true, color: 'invalid',
  })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error.message, 'Unknown section color')
  assert.deepEqual((await call('state', {})).value.sections, [section])

  assert.equal((await call('set-flags', { id: 'writer', pinned: true })).ok, true)
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.deepEqual(saved.sections, [section])
})

test('first Main Bot never joins a section, and duplicating a Bot keeps its sectionId', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)

  const sec = (await call('section-save', { name: '研发组', items: ['chief', 'writer'] })).value
  let state = (await call('state', {})).value
  assert.equal(state.bots.find(b => b.id === 'chief').sectionId, undefined)
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, sec.id)

  // Duplicating writer keeps sectionId on the copy
  const copy = (await call('duplicate-bot', { id: 'writer' })).value
  assert.equal(copy.sectionId, sec.id)

  // Promoting writer to first Main Bot clears its sectionId
  await call('set-main', { id: 'writer', main: true, primary: true })
  state = (await call('state', {})).value
  assert.equal(state.mainBotId, 'writer')
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, undefined)
})

test('Main Bot tools create_bot, update_bot, create_group, update_group, and list_bots support sections', async (t) => {
  const { call, tool, stop } = start(baseTeam())
  t.after(stop)
  const mainExec = { agent: { id: 'chief', session: { id: 'chief' } } }
  const workerExec = { agent: { id: 'writer', session: { id: 'writer' } } }

  // create_bot with section creates the section automatically
  const createOut = await tool('create_bot').execute({
    name: 'Designer',
    role: 'UI',
    instructions: 'Design UI.',
    section: '短视频线',
  }, mainExec)
  assert.match(createOut, /Created Designer/)

  let state = (await call('state', {})).value
  const sec = state.sections.find(s => s.name === '短视频线')
  assert.ok(sec)
  assert.equal(state.bots.find(b => b.name === 'Designer').sectionId, sec.id)

  // Non-Main Bot cannot move itself between sidebar sections
  const denied = await tool('update_bot').execute({ section: '短视频线' }, workerExec)
  assert.match(denied, /Only the user or a Main Bot can move/)

  // Main Bot moves Writer and Video Room into the section
  await tool('update_bot').execute({ bot: 'Writer', section: '短视频线' }, mainExec)
  const groupOut = await tool('update_group').execute({ group: 'Video Room', section: '短视频线' }, mainExec)
  assert.match(groupOut, /moved it to section "短视频线"/)

  // list_bots shows section tags
  const listed = await tool('list_bots').execute({}, mainExec)
  assert.match(listed, /Writer \(Copy, section "短视频线"/)
  assert.match(listed, /"Video Room" — members: .*section: 短视频线/)

  // Clearing section with empty string
  await tool('update_bot').execute({ bot: 'Writer', section: '' }, mainExec)
  await tool('update_group').execute({ group: 'Video Room', section: '' }, mainExec)
  state = (await call('state', {})).value
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, undefined)
  assert.equal(state.rooms.find(r => r.id === 'r1').sectionId, undefined)
})

test('loading state.json drops orphan sectionIds that point to missing sections', async (t) => {
  const saved = {
    ...baseTeam(),
    sections: [{ id: 'sec-valid', name: 'Valid', collapsed: true, color: 'blue' }],
  }
  saved.bots.writer.sectionId = 'sec-valid'
  saved.bots.editor.sectionId = 'sec-missing'
  saved.bots.chief.sectionId = 'sec-valid'
  const { call, stop } = start(saved)
  t.after(stop)

  const state = (await call('state', {})).value
  assert.equal(state.bots.find(b => b.id === 'writer').sectionId, 'sec-valid')
  assert.equal(state.bots.find(b => b.id === 'editor').sectionId, undefined)
  assert.equal(state.bots.find(b => b.id === 'chief').sectionId, undefined)
})

test('section-add menu offers both creating a new Bot/group in the section and adding existing ones', async () => {
  const opened = []
  const flagged = []
  const chief = { id: 'chief', name: 'Chief', createdAt: 1 }
  const writer = { id: 'writer', name: 'Writer', sectionId: 'sec-1', createdAt: 2 }
  const editor = { id: 'editor', name: 'Editor', createdAt: 3 }
  const room = { id: 'r1', name: 'Video Room', members: ['writer', 'editor'], createdAt: 4 }
  const roster = {
    mainBotId: 'chief',
    mainBotIds: ['chief'],
    bots: [chief, writer, editor],
    rooms: [room],
    sections: [{ id: 'sec-1', name: '短视频矩阵', collapsed: true, color: 'orange' }],
    byId: { chief, writer, editor },
    roomsById: { r1: room },
    agentsById: {},
    exchangeTurns: {},
    ready: true,
  }
  const actions = {
    closeMenu() {},
    openNewChat: (mode, secId) => opened.push([mode, secId]),
    setFlags: (id, patch) => flagged.push([id, patch]),
    reportError() {},
  }
  const tree = ContextMenu({
    menu: { kind: 'section-add', id: 'sec-1', x: 100, y: 100 },
    roster,
    actions,
  })
  const buttons = []
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (!node || typeof node !== 'object') return
    if (typeof node.type === 'function' && node.type !== react.Fragment) {
      walk(node.type(node.props ?? {}))
      return
    }
    if (node.type === 'button' && node.props?.role === 'menuitem') buttons.push(node)
    walk(node.props?.children)
  }
  walk(tree)
  // 2 create buttons (Create new Bot, Create group chat) + 3 existing candidates (Writer, Editor, Video Room)
  assert.equal(buttons.length, 5)
  buttons[0].props.onClick()
  buttons[1].props.onClick()
  assert.deepEqual(opened, [['create', 'sec-1'], ['group', 'sec-1']])

  // Writer is already in sec-1, so clicking toggles it out (null); Editor is not, so clicking moves it into sec-1
  buttons[2].props.onClick()
  buttons[3].props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(flagged)), [['writer', { sectionId: null }], ['editor', { sectionId: 'sec-1' }]])

  // Collapsed section in TeamSidebar keeps the active conversation peeking out
  // once, and marks the folded body inert + aria-hidden.
  const sidebarTree = TeamSidebar({
    wide: true,
    actions: { ...actions, openSession: id => id, openAgent: id => id, openAgentSession: id => id, newAgentSession: id => id },
    useRoster: pick => pick(roster),
    useUi: pick => pick({ unread: {} }),
    useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: ['writer'], byId: { writer: { id: 'writer', retainedBy: { mainView: 1 } } } }),
    useSessionStatus: pick => pick(new Map()),
    useSessionRetainInfo: (id, pick) => pick(id === 'writer' ? { retainedBy: { mainView: 1 } } : {}),
    useActivity: pick => pick({}),
    useWork: pick => pick({}),
    useUpdate: () => ({}),
  })
  let peekFound = false
  let bodyInert = false
  let writerRows = 0
  let writerInBody = false
  const walkSidebar = (node, inBody = false) => {
    if (Array.isArray(node)) { node.forEach(child => walkSidebar(child, inBody)); return }
    if (!node || typeof node !== 'object') return
    if (typeof node.type === 'function' && node.type !== react.Fragment) {
      walkSidebar(node.type(node.props ?? {}), inBody)
      return
    }
    if (node.props?.className === 'bt-sec-peek') peekFound = true
    if (node.props?.className === 'bt-sec-body' && node.props?.inert === true && node.props?.['aria-hidden'] === true) bodyInert = true
    const here = inBody || node.props?.className === 'bt-sec-body'
    if (node.props?.['data-bot-id'] === 'writer') { writerRows += 1; writerInBody = here }
    walkSidebar(node.props?.children, here)
  }
  walkSidebar(sidebarTree)
  assert.equal(peekFound, false)
  assert.equal(bodyInert, true)
  assert.equal(writerRows, 1)
  assert.equal(writerInBody, true)
})

test('expanded section hover guide rail sits strictly inside the left gutter outside row pills', () => {
  const bodyRule = SIDEBAR_CSS.match(/\.bt-sec-body-in\{([^}]*)\}/)?.[1] ?? ''
  const railRule = SIDEBAR_CSS.match(/\.bt-sec\[data-collapsed=false\]:hover\s+\.bt-sec-body-in::before\{([^}]*)\}/)?.[1] ?? ''
  const paddingLeft = Number(bodyRule.match(/padding-left:\s*([\d.]+)px/)?.[1])
  const railLeft = Number(railRule.match(/left:\s*([\d.]+)px/)?.[1])
  const railWidth = Number(railRule.match(/width:\s*([\d.]+)px/)?.[1])
  assert.ok(Number.isFinite(paddingLeft) && paddingLeft > 0, 'section body must reserve a left gutter for the guide rail')
  assert.ok(Number.isFinite(railLeft) && railLeft >= 0, 'hover guide rail must specify a non-negative left offset')
  assert.ok(Number.isFinite(railWidth) && railWidth > 0, 'hover guide rail must specify a positive width')
  assert.ok(
    railLeft + railWidth + 2 <= paddingLeft,
    `hover guide rail (${railLeft}px + ${railWidth}px) must stay clear of row backgrounds starting at ${paddingLeft}px`,
  )
})

test('section header avoids accidental double-click rename, supports F2, and guards Escape+blur', () => {
  const chief = { id: 'chief', name: 'Chief', createdAt: 1 }
  const writer = { id: 'writer', name: 'Writer', sectionId: 'sec-1', createdAt: 2 }
  const roster = {
    mainBotId: 'chief',
    mainBotIds: ['chief'],
    bots: [chief, writer],
    rooms: [],
    agents: [],
    sections: [{ id: 'sec-1', name: 'RealAPIPricing', collapsed: true }],
    byId: { chief, writer },
    roomsById: {},
    agentsById: {},
    exchangeTurns: {},
    ready: true,
  }
  const renamed = []
  const saved = []
  let ended = 0
  const actions = {
    openSession: id => id,
    openAgent: id => id,
    openAgentSession: id => id,
    newAgentSession: id => id,
    openMenu() {},
    beginSectionRename: id => renamed.push(id),
    endSectionRename: () => { ended += 1 },
    saveSection: payload => { saved.push(payload); return Promise.resolve(payload) },
    reportError() {},
  }
  const render = (uiState) => TeamSidebar({
    wide: true,
    actions,
    useRoster: pick => pick(roster),
    useUi: pick => pick({ unread: {}, ...uiState }),
    useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }),
    useSessionStatus: pick => pick(new Map()),
    useSessionRetainInfo: (_id, pick) => pick({}),
    useActivity: pick => pick({}),
    useWork: pick => pick({}),
    useUpdate: () => ({}),
  })
  const findAll = (tree, pred) => {
    const out = []
    const walk = (node) => {
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (!node || typeof node !== 'object') return
      if (typeof node.type === 'function' && node.type !== react.Fragment) {
        walk(node.type(node.props ?? {}))
        return
      }
      if (pred(node)) out.push(node)
      walk(node.props?.children)
    }
    walk(tree)
    return out
  }

  // Collapsed header: no double-click rename handler, F2 still starts rename.
  const head = findAll(render({}), n => n.type === 'button' && n.props?.className === 'bt-sec-head')[0]
  assert.ok(head)
  assert.equal(head.props.onDoubleClick, undefined, 'section header must not bind onDoubleClick to rename')
  let prevented = false
  let stopped = false
  head.props.onKeyDown({ key: 'F2', preventDefault: () => { prevented = true }, stopPropagation: () => { stopped = true } })
  assert.equal(prevented, true)
  assert.equal(stopped, true)
  assert.deepEqual(renamed, ['sec-1'])

  // Escape followed by a trailing blur before unmount must not save the edited text.
  const input = findAll(render({ renameSection: 'sec-1' }), n => n.type === 'input')[0]
  assert.ok(input)
  input.props.ref.current = { value: 'Accidental Rename' }
  input.props.onKeyDown({ key: 'Escape', nativeEvent: { isComposing: false }, preventDefault() {} })
  input.props.onBlur()
  assert.equal(ended, 1)
  assert.deepEqual(saved, [])

  // Rail mode renders exactly one [data-sec-id] node per section whether collapsed or expanded.
  for (const collapsed of [true, false]) {
    const railRoster = { ...roster, sections: [{ id: 'sec-1', name: 'RealAPIPricing', collapsed }] }
    const railTree = TeamSidebar({
      wide: false,
      actions,
      useRoster: pick => pick(railRoster),
      useUi: pick => pick({ unread: {} }),
      useRegistry: pick => pick({}),
      useFrame: pick => pick({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 0 }),
      useSidebarPref: pick => pick('rail'),
      useSessions: pick => pick({ ids: [], byId: {} }),
      useSessionStatus: pick => pick(new Map()),
      useSessionRetainInfo: (_id, pick) => pick({}),
      useActivity: pick => pick({}),
      useWork: pick => pick({}),
      useUpdate: () => ({}),
    })
    const secNodes = findAll(railTree, n => n.props?.['data-sec-id'] === 'sec-1')
    assert.equal(secNodes.length, 1, `rail mode collapsed=${collapsed} must emit exactly one data-sec-id`)
  }
})

test('section expand/collapse CSS avoids overshoot, padding jumps, and sticky mouse focus actions', () => {
  const slideRule = `grid-template-rows ${SPRING_SLIDE.duration}ms ${SPRING_SLIDE.easing}`
  assert.ok(SIDEBAR_CSS.includes(`.bt-sec-body{display:grid;grid-template-rows:1fr;transition:${slideRule}}`))
  assert.ok(SIDEBAR_CSS.includes(`.bt-agent-sub{display:grid;grid-template-rows:0fr;transition:${slideRule}}`))
  assert.equal(SIDEBAR_CSS.includes('.bt-sec[data-collapsed=false] .bt-sec-body-in{padding-top:'), false)
  assert.equal(SIDEBAR_CSS.includes('.bt-agent-sub[data-open] .bt-agent-sub-in{padding-top:'), false)
  assert.ok(SIDEBAR_CSS.includes('.bt-sec-head-wrap:is(:hover,:has(:focus-visible)) .bt-sec-acts'))
  assert.ok(SIDEBAR_CSS.includes('.bt-sec-head-wrap:is(:hover,:has(:focus-visible)) .bt-sec-tail'))
  assert.equal(SIDEBAR_CSS.includes(':focus-within'), false)
  assert.equal(SIDEBAR_CSS.includes('bt-sec-count-hide'), false)
  assert.ok(SHELL_CSS.includes('.bt-list{position:relative;') && SHELL_CSS.includes('overscroll-behavior:contain'))
})

test('wide-mode section toggle does not run stale useListGlide WAAPI jumps, while reorders glide cleanly', async () => {
  let layoutEffects = []
  let refs = []
  let refCursor = 0
  let resizeCallback = null
  const statefulReact = {
    ...react,
    useRef: (initial) => {
      const idx = refCursor++
      if (idx >= refs.length) refs.push({ current: initial })
      return refs[idx]
    },
    useLayoutEffect: (fn, deps) => { layoutEffects.push({ fn, deps }) },
  }
  const mod2 = { exports: {} }
  const makeNode = (dataset, offsetTop, parent = null) => {
    const animations = []
    return {
      dataset,
      offsetTop,
      offsetParent: parent,
      closest: sel => (sel === '[data-sec-id]' && parent?.dataset?.secId ? parent : null),
      getAnimations: () => animations,
      animate: (frames, opts) => {
        const anim = { id: opts?.id, frames, opts, cancelled: false, cancel() { this.cancelled = true } }
        animations.push(anim)
        return anim
      },
      _animations: animations,
    }
  }
  const listNode = {
    children: [],
    _rows: [],
    querySelectorAll: () => listNode._rows,
    addEventListener() {},
    removeEventListener() {},
  }
  const secA = makeNode({ secId: 'sec-a' }, 400, listNode)
  const botA = makeNode({ botId: 'b1' }, 32, secA)
  const secB = makeNode({ secId: 'sec-b' }, 490, listNode)
  listNode._rows = [secA, botA, secB]
  listNode.children = [secA, secB]

  const fakeStyle = () => ({ id: '', dataset: {}, textContent: '', sheet: { cssRules: [{ style: { setProperty() {}, removeProperty() {} } }] }, setAttribute() {}, remove() {} })
  runInNewContext(outputFiles[0].text, {
    module: mod2,
    exports: mod2.exports,
    require: name => (name === 'react' ? statefulReact : name === 'react-dom' ? { createPortal: node => node } : {}),
    window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    document: {
      body: {},
      head: { appendChild() {}, querySelector: () => null },
      documentElement: { hasAttribute: () => false, setAttribute() {}, removeAttribute() {} },
      createElement: () => fakeStyle(),
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
    },
    ResizeObserver: class {
      constructor(cb) { resizeCallback = cb }
      observe() {}
      disconnect() {}
    },
  })

  const chief = { id: 'chief', name: 'Chief', createdAt: 1 }
  const b1 = { id: 'b1', name: 'Bot 1', sectionId: 'sec-a', createdAt: 2 }
  const b2 = { id: 'b2', name: 'Bot 2', sectionId: 'sec-b', createdAt: 3 }
  const actions = {
    openSession: id => id, openAgent: id => id, openAgentSession: id => id, newAgentSession: id => id,
    openMenu() {}, reportError() {},
  }
  const prevDeps = new Map()
  const cleanups = new Map()
  const renderSidebar = (sections) => {
    refCursor = 0
    layoutEffects = []
    const roster = {
      mainBotId: 'chief', mainBotIds: ['chief'],
      bots: [chief, b1, b2], rooms: [], agents: [], sections,
      byId: { chief, b1, b2 }, roomsById: {}, agentsById: {}, exchangeTurns: {}, ready: true,
    }
    const tree = mod2.exports.TeamSidebar({
      wide: true, actions,
      useRoster: pick => pick(roster),
      useUi: pick => pick({ unread: {} }),
      useRegistry: pick => pick({}),
      useSessions: pick => pick({ ids: [], byId: {} }),
      useSessionStatus: pick => pick(new Map()),
      useSessionRetainInfo: (_id, pick) => pick({}),
      useActivity: pick => pick({}),
      useWork: pick => pick({}),
      useUpdate: () => ({}),
    })
    // Bind listRef on the rendered .bt-list div
    const bindList = (node) => {
      if (Array.isArray(node)) { node.forEach(bindList); return }
      if (!node || typeof node !== 'object') return
      if (typeof node.type === 'function' && node.type !== react.Fragment) { bindList(node.type(node.props ?? {})); return }
      if (node.props?.className === 'bt-list' && node.props.ref) node.props.ref.current = listNode
      bindList(node.props?.children)
    }
    bindList(tree)
    layoutEffects.forEach((eff, i) => {
      const prev = prevDeps.get(i)
      const changed = !prev || !eff.deps || prev.length !== eff.deps.length || eff.deps.some((d, j) => !Object.is(d, prev[j]))
      if (changed) {
        cleanups.get(i)?.()
        const cleanup = eff.fn()
        if (typeof cleanup === 'function') cleanups.set(i, cleanup)
        prevDeps.set(i, eff.deps)
      }
    })
  }

  // 1. Initial mount captures baseline without animating
  renderSidebar([{ id: 'sec-a', name: 'A', collapsed: false }, { id: 'sec-b', name: 'B', collapsed: true }])
  assert.equal(secA._animations.length, 0)
  assert.equal(secB._animations.length, 0)

  // 2. Simulate DSH Agent expanding above (+140px) — ResizeObserver updates baseline
  secA.offsetTop = 540
  secB.offsetTop = 630
  resizeCallback?.()

  // 3. Toggling sec-b collapsed -> expanded in wide mode must NOT trigger useListGlide
  renderSidebar([{ id: 'sec-a', name: 'A', collapsed: false }, { id: 'sec-b', name: 'B', collapsed: false }])
  assert.equal(secA._animations.length, 0, 'section fold toggle must not trigger WAAPI jump on secA')
  assert.equal(secB._animations.length, 0, 'section fold toggle must not trigger WAAPI jump on secB')
  assert.equal(botA._animations.length, 0, 'section fold toggle must not trigger WAAPI jump on child bot')

  // 4. Reordering sections (sec-b moves above sec-a) glides sec-a and sec-b once without double-translating botA
  secB.offsetTop = 540
  secA.offsetTop = 630
  renderSidebar([{ id: 'sec-b', name: 'B', collapsed: false }, { id: 'sec-a', name: 'A', collapsed: false }])
  assert.equal(secA._animations.length, 1)
  assert.equal(secA._animations[0].frames[0].transform, 'translateY(-90px)')
  assert.equal(secB._animations.length, 1)
  assert.equal(secB._animations[0].frames[0].transform, 'translateY(90px)')
  assert.equal(botA._animations.length, 0, 'child row inside a gliding section must not double-translate')
})

test('a wide type group folds in CSS, so the glide key ignores the fold', async () => {
  let layoutEffects = []
  let refs = []
  let refCursor = 0
  const statefulReact = {
    ...react,
    useRef: (initial) => {
      const idx = refCursor++
      if (idx >= refs.length) refs.push({ current: initial })
      return refs[idx]
    },
    useLayoutEffect: (fn, deps) => { layoutEffects.push({ fn, deps }) },
  }
  const mod2 = { exports: {} }
  const animate = ({ offsetTop }) => {
    const animations = []
    return {
      dataset: {}, offsetTop, offsetParent: null,
      closest: () => null,
      getAnimations: () => animations,
      animate: (frames, opts) => {
        const anim = { id: opts?.id, frames, opts, cancelled: false, cancel() { this.cancelled = true } }
        animations.push(anim)
        return anim
      },
      _animations: animations,
    }
  }
  const direct = animate({ offsetTop: 300 })
  direct.dataset = { secId: 'chat-type-direct', secType: 'direct' }
  const room = animate({ offsetTop: 420 })
  room.dataset = { secId: 'chat-type-room', secType: 'room' }
  const listNode = {
    children: [direct, room],
    _rows: [direct, room],
    querySelectorAll: () => listNode._rows,
    addEventListener() {},
    removeEventListener() {},
  }
  const fakeStyle = () => ({ id: '', dataset: {}, textContent: '', sheet: { cssRules: [{ style: { setProperty() {}, removeProperty() {} } }] }, setAttribute() {}, remove() {} })
  runInNewContext(outputFiles[0].text, {
    module: mod2,
    exports: mod2.exports,
    require: name => (name === 'react' ? statefulReact : name === 'react-dom' ? { createPortal: node => node } : {}),
    window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    document: {
      body: {},
      head: { appendChild() {}, querySelector: () => null },
      documentElement: { hasAttribute: () => false, setAttribute() {}, removeAttribute() {} },
      createElement: () => fakeStyle(),
      getElementById: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
    },
    ResizeObserver: class { observe() {} disconnect() {} },
  })

  const chief = { id: 'chief', name: 'Chief', createdAt: 1 }
  const writer = { id: 'writer', name: 'Writer', createdAt: 2 }
  const studio = { id: 'studio', name: 'Studio', members: ['chief', 'writer'], createdAt: 3 }
  const actions = {
    openSession: id => id, openAgent: id => id, openAgentSession: id => id, newAgentSession: id => id,
    openMenu() {}, reportError() {},
  }
  const prevDeps = new Map()
  const cleanups = new Map()
  const renderSidebar = (folds, offsets = {}) => {
    refCursor = 0
    if (offsets.direct !== undefined) direct.offsetTop = offsets.direct
    if (offsets.room !== undefined) room.offsetTop = offsets.room
    layoutEffects = []
    const roster = {
      mainBotId: 'chief', mainBotIds: ['chief'],
      bots: [chief, writer], rooms: [studio], agents: [],
      sections: [], byId: { chief, writer, studio }, roomsById: { studio }, agentsById: {},
      exchangeTurns: {}, ready: true,
    }
    const tree = mod2.exports.TeamSidebar({
      wide: true, actions,
      listView: { mode: 'type', folds, onModeChange() {}, onFoldChange() {} },
      useRoster: pick => pick(roster),
      useUi: pick => pick({ unread: {} }),
      useRegistry: pick => pick({}),
      useSessions: pick => pick({ ids: [], byId: {} }),
      useSessionStatus: pick => pick(new Map()),
      useSessionRetainInfo: (_id, pick) => pick({}),
      useActivity: pick => pick({}),
      useWork: pick => pick({}),
      useUpdate: () => ({}),
    })
    const bindList = (node) => {
      if (Array.isArray(node)) { node.forEach(bindList); return }
      if (!node || typeof node !== 'object') return
      if (typeof node.type === 'function' && node.type !== react.Fragment) { bindList(node.type(node.props ?? {})); return }
      if (node.props?.className === 'bt-list' && node.props.ref) node.props.ref.current = listNode
      bindList(node.props?.children)
    }
    bindList(tree)
    layoutEffects.forEach((eff, i) => {
      const prev = prevDeps.get(i)
      const changed = !prev || !eff.deps || prev.length !== eff.deps.length || eff.deps.some((d, j) => !Object.is(d, prev[j]))
      if (changed) {
        cleanups.get(i)?.()
        const cleanup = eff.fn()
        if (typeof cleanup === 'function') cleanups.set(i, cleanup)
        prevDeps.set(i, eff.deps)
      }
    })
  }

  // The first type render captures the baseline. Folding a group moves the rows below
  // it, and the CSS grid transition already shows that, so the glide must stay out of
  // it: a key that carried the fold would translate the group a second time.
  renderSidebar({}, { direct: 300, room: 420 })
  assert.equal(direct._animations.length, 0)
  assert.equal(room._animations.length, 0)
  renderSidebar({ direct: true }, { direct: 300, room: 320 })
  assert.equal(direct._animations.length, 0, 'folding a type group must not glide it')
  assert.equal(room._animations.length, 0, 'folding one type group must not glide the other')
})
