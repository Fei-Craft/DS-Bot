import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import ts from 'typescript'
import { sheetAwareKeyboardBehavior } from './keyboard-avoidance.ts'

function parseTsx(relativePath: string): ts.SourceFile {
  const fullPath = fileURLToPath(new URL(relativePath, import.meta.url))
  return ts.createSourceFile(fullPath, readFileSync(fullPath, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
}

test('sheetAwareKeyboardBehavior enforces single-ownership Android keyboard avoidance', () => {
  // Inside a Sheet on Android, SheetBody already owns <KeyboardAvoidingView behavior="padding">.
  assert.equal(sheetAwareKeyboardBehavior('android', true), undefined)
  // Standalone on Android (!inSheet), the screen owns a single padding KeyboardAvoidingView.
  assert.equal(sheetAwareKeyboardBehavior('android', false), 'padding')
  // On iOS, Sheet renders a plain View so the screen always uses padding.
  assert.equal(sheetAwareKeyboardBehavior('ios', true), 'padding')
  assert.equal(sheetAwareKeyboardBehavior('ios', false), 'padding')
  // Other platforms (e.g. web) do not apply KeyboardAvoidingView behavior.
  assert.equal(sheetAwareKeyboardBehavior('web', false), undefined)
  assert.equal(sheetAwareKeyboardBehavior('web', true), undefined)
})

test('Sheet, NeedsSheet, and NeedsYou uphold the single-ownership Android keyboard avoidance invariant', () => {
  const sheetSf = parseTsx('../nav/sheet.tsx')
  const shellSf = parseTsx('../nav/ShellB.tsx')
  const needsSf = parseTsx('../screens/NeedsYou.tsx')

  // 1. Sheet provides InSheet context (true) and owns Android KeyboardAvoidingView behavior="padding".
  let sheetProvidesInSheet = false
  let sheetAndroidKAVBehavior: string | null = null
  const visitSheet = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sheetSf)
      if (tag === 'InSheet.Provider') {
        for (const prop of node.attributes.properties) {
          if (ts.isJsxAttribute(prop) && prop.name.getText(sheetSf) === 'value' && prop.initializer?.getText(sheetSf) === '{true}') {
            sheetProvidesInSheet = true
          }
        }
      }
      if (tag === 'KeyboardAvoidingView') {
        for (const prop of node.attributes.properties) {
          if (ts.isJsxAttribute(prop) && prop.name.getText(sheetSf) === 'behavior' && prop.initializer && ts.isStringLiteral(prop.initializer)) {
            sheetAndroidKAVBehavior = prop.initializer.text
          }
        }
      }
    }
    ts.forEachChild(node, visitSheet)
  }
  visitSheet(sheetSf)
  assert.equal(sheetProvidesInSheet, true, 'Expected Sheet to provide InSheet.Provider value={true}')
  assert.equal(sheetAndroidKAVBehavior, 'padding', 'Expected SheetBody to own Android KeyboardAvoidingView behavior="padding"')

  // 2. NeedsSheet in ShellB wraps NeedsYou inside <Sheet>.
  let needsYouInsideSheet = false
  const visitShell = (node: ts.Node, inSheetJsx: boolean) => {
    const isSheetEl = ts.isJsxElement(node) && node.openingElement.tagName.getText(shellSf) === 'Sheet'
    const nextInSheet = inSheetJsx || isSheetEl
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(shellSf) === 'NeedsYou') {
      if (nextInSheet) needsYouInsideSheet = true
    }
    ts.forEachChild(node, child => visitShell(child, nextInSheet))
  }
  visitShell(shellSf, false)
  assert.equal(needsYouInsideSheet, true, 'Expected ShellB NeedsSheet to wrap NeedsYou inside <Sheet>')

  // 3. NeedsYou calls useInSheet() and delegates its KeyboardAvoidingView behavior to sheetAwareKeyboardBehavior,
  //    never nesting an unconditional Android KeyboardAvoidingView (e.g. behavior="height").
  let callsUseInSheet = false
  const kavBehaviors: string[] = []
  const visitNeeds = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(needsSf) === 'useInSheet') {
      callsUseInSheet = true
    }
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(needsSf) === 'KeyboardAvoidingView') {
      for (const prop of node.attributes.properties) {
        if (ts.isJsxAttribute(prop) && prop.name.getText(needsSf) === 'behavior' && prop.initializer) {
          kavBehaviors.push(prop.initializer.getText(needsSf))
        }
      }
    }
    ts.forEachChild(node, visitNeeds)
  }
  visitNeeds(needsSf)
  assert.equal(callsUseInSheet, true, 'Expected NeedsYou to read sheet context via useInSheet()')
  assert.equal(kavBehaviors.length, 1, 'Expected NeedsYou to configure a single KeyboardAvoidingView')
  assert.match(
    kavBehaviors[0],
    /sheetAwareKeyboardBehavior\(Platform\.OS,\s*inSheet\)/,
    'Expected NeedsYou KeyboardAvoidingView behavior to use sheetAwareKeyboardBehavior(Platform.OS, inSheet)',
  )
})
