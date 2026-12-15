import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import type { TeamState } from '../connection.ts'
import { botsInSection, drawerSections } from './sections.ts'

// A rendered tree node: the JSX runtime below builds plain {type, props} objects.
type Node = { type: unknown; props: Record<string, any> }

const source = ts.transpileModule(readFileSync(new URL('../screens/TeamList.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText

const team: TeamState = {
  revision: 1,
  mainBotId: 'm1',
  mainBotIds: ['m1'],
  bots: [
    { id: 'm1', name: 'Chief' },
    { id: 'u1', name: 'Loose', lastAt: 50 },
    { id: 'a1', name: 'Alpha one', sectionId: 'a', lastAt: 40 },
    { id: 'a2', name: 'Alpha two', sectionId: 'a', lastAt: 30 },
    { id: 'b1', name: 'Beta one', sectionId: 'b', lastAt: 20 },
    { id: 'b2', name: 'Beta two', sectionId: 'b', lastAt: 10 },
  ],
  rooms: [],
  sections: [
    { id: 'a', name: 'Alpha', color: 'blue' },
    { id: 'b', name: 'Beta', collapsed: true },
  ],
}

function harness(initial: TeamState) {
  let current = initial
  const calls: unknown[] = []
  const atoms: any[] = []
  let cursor = 0
  const jsx = (type: unknown, props: Node['props']) => ({ type, props })
  const reactNative: Record<string, unknown> = {
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: function Pressable() { return null },
    Text: function Text() { return null },
    View: function View() { return null },
    SectionList: function SectionList() { return null },
  }
  const modules: Record<string, unknown> = {
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    react: {
      useContext: () => true, // MarksShown
      useEffect: () => {},
      useMemo: (fn: () => unknown) => fn(),
      useRef: (value: unknown) => {
        const index = cursor++
        if (!(index in atoms)) atoms[index] = { current: value }
        return atoms[index]
      },
      useState: (value: unknown) => {
        const index = cursor++
        if (!(index in atoms)) atoms[index] = value
        return [atoms[index], (next: unknown) => { atoms[index] = next }]
      },
      useSyncExternalStore: () => 0,
    },
    'react-native': reactNative,
    'react-native-reanimated': {
      default: { View: function AnimatedView() { return null } },
      useAnimatedStyle: (updater: () => unknown) => updater(),
      useSharedValue: (value: unknown) => ({ value }),
      useReducedMotion: () => false,
      withSpring: (value: number) => value,
    },
    '../../../ds-bot/src/shared/conversation-order.js': { orderConversations: (list: any[]) => list },
    '../team/context.tsx': {
      useTeam: () => ({
        team: current,
        error: null,
        computer: { hostDeviceId: 'host' },
        call: async (endpoint: string, payload: unknown) => { calls.push([endpoint, payload]); return {} },
      }),
    },
    '../nav/pending.ts': { roomHasPending: () => false },
    '../team/mark-state.ts': {
      botMarkState: () => 'idle',
      botPreviewKind: () => ({ kind: 'idle' }),
      botRunning: () => false,
      hasUnreadBotReply: () => false,
    },
    '../team/seen.ts': { isUnread: () => false, seenVersion: () => 0, subscribeSeen: () => () => {} },
    '../ui/i18n.ts': { getLang: () => 'en', t: (text: string) => text },
    '../ui/tokens.ts': {
      inkColor: (color: string) => color,
      radius: {},
      type: {},
      useTheme: () => ({ p: new Proxy({}, { get: () => '#000' }), dark: false }),
    },
    '../ui/marks.tsx': {
      Avatar: function Avatar() { return null },
      BotMark: function BotMark() { return null },
      RoomAvatar: function RoomAvatar() { return null },
    },
    '../ui/avatar/LiveMark.tsx': { MarksShown: { Provider: function Provider() { return null } } },
    '../ui/icons.tsx': {
      ChevronRightIcon: function ChevronRightIcon() { return null },
      FishLogo: function FishLogo() { return null },
      PinMarkIcon: function PinMarkIcon() { return null },
    },
    '../ui/phrases.ts': { roomTitle: (room: { name?: string }) => room.name ?? '', workPhrase: () => '' },
    '../nav/team-list-empty.ts': { teamListEmptyMessage: () => null },
    '../team/sections.ts': { drawerSections, botsInSection },
    './chat/settled.ts': { cleanPreview: () => undefined },
  }
  const exports: Record<string, any> = {}
  runInNewContext(source, { exports, require: (name: string) => modules[name] ?? {}, console })
  const render = (props: { onOpen: (target: unknown) => void; query?: string }) => {
    cursor = 0
    return exports.TeamList(props) as Node
  }
  const setTeam = (next: TeamState) => { current = next }
  return { render, calls, setTeam, reactNative }
}

function nodes(node: unknown): Node[] {
  if (Array.isArray(node)) return node.flatMap(nodes)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as Node
  const children = element.props?.children
  return [element, ...nodes(children)]
}

function findSectionList(tree: Node, reactNative: Record<string, unknown>): Node {
  const list = nodes(tree).find(node => node.type === reactNative.SectionList)
  assert.ok(list, 'TeamList renders a SectionList')
  return list
}

test('TeamList splits entries into the sidebar sections and folds one through section-save', async () => {
  const h = harness(team)
  const tree = h.render({ onOpen: () => {} })
  const list = findSectionList(tree, h.reactNative)
  assert.deepEqual(list.props.sections.map((section: any) => section.key), ['ungrouped', 'section-a', 'section-b'])
  assert.deepEqual(list.props.sections[0].data.map((entry: any) => entry.item.id), ['u1'])
  assert.deepEqual(list.props.sections[1].data.map((entry: any) => entry.item.id), ['a1', 'a2'])
  // Collapsed section keeps its count but hands no rows to the list.
  assert.deepEqual(list.props.sections[2].data, [])
  assert.equal(list.props.sections[2].entries.length, 2)

  // Native SectionList passes a section as the viewable item to keyExtractor for its header.
  const keyExtractor = list.props.keyExtractor
  assert.equal(keyExtractor(list.props.sections[1].data[0], 2), 'bot-a1')
  assert.equal(keyExtractor(list.props.sections[1], 0), 'section-a')
  assert.equal(keyExtractor(list.props.sections[0], 0), 'ungrouped')

  // Grouped rows are indented under a guide rail and their headers pin while scrolling.
  assert.equal(list.props.stickySectionHeadersEnabled, true)
  const wrapped = list.props.renderItem({ item: list.props.sections[1].data[0], index: 0, section: list.props.sections[1] }) as Node
  assert.equal(wrapped.type, h.reactNative.View)
  assert.ok(Array.isArray(wrapped.props.style))
  const ungroupedRow = list.props.renderItem({ item: list.props.sections[0].data[0], index: 0, section: list.props.sections[0] }) as Node
  assert.notEqual(ungroupedRow.type, h.reactNative.View)

  const renderHeader = list.props.renderSectionHeader
  assert.equal(renderHeader({ section: list.props.sections[0] }), null, 'the ungrouped block has no header')
  const headerOf = (section: any) => {
    const wrap = renderHeader({ section }) as Node
    const inner = nodes(wrap).find(node => node.props?.group !== undefined)!
    return (inner.type as (props: unknown) => Node)(inner.props)
  }
  const header = headerOf(list.props.sections[1])
  assert.ok(nodes(header).some(node => node.props?.children === 'Alpha'))
  assert.ok(nodes(header).some(node => node.props?.children === 2))

  const collapsedHeader = headerOf(list.props.sections[2])
  const pressable = nodes(collapsedHeader).find(node => node.props?.accessibilityRole === 'button')!
  assert.equal(pressable.props.accessibilityState.expanded, false)
  pressable.props.onPress()
  await new Promise(setImmediate)
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls)), [['section-save', { id: 'b', collapsed: false }]])
})

test('TeamList shows the section count it has after a search and drops empty groups while searching', () => {
  const h = harness(team)
  const tree = h.render({ onOpen: () => {}, query: 'alpha' })
  const list = findSectionList(tree, h.reactNative)
  assert.deepEqual(list.props.sections.map((section: any) => section.key), ['section-a'])
  assert.deepEqual(list.props.sections[0].data.map((entry: any) => entry.item.id), ['a1', 'a2'])
})

test('a section whose id is missing from the team is shown as ungrouped', () => {
  const orphan: TeamState = { ...team, sections: [{ id: 'a', name: 'Alpha' }] }
  const h = harness(orphan)
  const list = findSectionList(h.render({ onOpen: () => {} }), h.reactNative)
  assert.deepEqual(list.props.sections.map((section: any) => section.key), ['ungrouped', 'section-a'])
  assert.deepEqual(list.props.sections[0].data.map((entry: any) => entry.item.id), ['u1', 'b1', 'b2'])
})
