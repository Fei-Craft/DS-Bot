import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classicListGroups, classicListRow, classicShortcutRows, folderGroupKey, moveClassicRow, orderClassicRows, pruneListPreferences, readListView } from '../ui/src/classic-list-model.js'

const row = (id, cwd, updatedAt) => classicListRow(id, { cwd, updatedAt }, 0)
const ids = rows => rows.map(entry => entry.id)

test('folder identity respects the platform and disambiguates duplicate basenames', () => {
  assert.equal(folderGroupKey('C:/One/Foo/'), folderGroupKey('c:\\one\\FOO'))
  assert.equal(folderGroupKey('//HOST/Share/'), folderGroupKey('\\\\host\\share'))
  assert.notEqual(folderGroupKey('/one/Foo'), folderGroupKey('/one/foo'))
  const rows = [row('a', '/one/src', 5), row('b', '/two/src', 4)]
  assert.deepEqual(classicListGroups(rows, {group:'folder'}).map(g => g.name), ['/one/src','/two/src'])
})

test('manual order keeps new sessions first and swaps just the visible neighbours', () => {
  const view = { ...readListView(), group: 'folder', sort: 'manual', manual: ['old','hidden'] }
  const rows = [row('old','/a',1), row('first','/a',5), row('other','/b',4), row('next','/a',3)]
  const ordered = orderClassicRows(rows, view)
  assert.deepEqual(ids(ordered), ['first','other','next','old'])
  const manual = moveClassicRow(view.manual, ordered, 'first', 'next')
  assert.deepEqual(manual, ['next','other','first','old','hidden'])
  assert.deepEqual(pruneListPreferences({ ...view, manual, collapsed: ['folder:/a','folder:/missing'] }, rows, [row('hidden','/archive',2)]),
    { manual, collapsed:['folder:/a'] })
})

test('pruning removes deleted sessions without losing temporary or incomplete groups', () => {
  const view = { ...readListView(), manual: ['a', 'gone'], collapsed: ['status:Running', 'folder:/work', 'month:2026-01'] }
  const active = [row('a', '', 0)]
  assert.deepEqual(pruneListPreferences(view, active, []), { manual: ['a'], collapsed: view.collapsed })
  assert.deepEqual(pruneListPreferences(view, [row('a', '/other', 10000)], []), {
    manual: ['a'], collapsed: ['status:Running'],
  })
})

test('shortcuts follow visible rows, tolerate missing snapshots and ignore archived views', () => {
  const roster = {agents:[{ sessions:['a','b','c'] }]}
  assert.deepEqual(ids(classicShortcutRows(roster)), ['c','b','a'])
  const view = { ...readListView(), group:'folder', sort:'prompt', collapsed:['folder:/b'] }
  const byId = { a:{cwd:'/a',updatedAt:99}, b:{cwd:'/b',lastPromptAt:90}, c:{cwd:'/a',lastPromptAt:80} }
  assert.deepEqual(ids(classicShortcutRows(roster, byId, undefined, view)), ['c','a'])
  assert.deepEqual(classicShortcutRows(roster, byId, undefined, {...view,archived:true}), [])
  assert.equal(classicListRow('a',{blank:true,title:'workspace'},0).title, '')
  assert.equal(classicListRow('b',{displayTitle:'  ',title:'  Name '},0).title, 'Name')
})
