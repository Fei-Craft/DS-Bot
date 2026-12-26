import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import ts from 'typescript'

function keyboardAvoidingBehaviors(sourceText: string): Array<{ ios: string | null; other: string | null }> {
  const sf = ts.createSourceFile('NeedsYou.tsx', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const found: Array<{ ios: string | null; other: string | null }> = []

  const stringValue = (expr: ts.Expression): string | null => {
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text
    return null
  }

  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf)
      if (tag === 'KeyboardAvoidingView') {
        let ios: string | null = null
        let other: string | null = null
        for (const prop of node.attributes.properties) {
          if (!ts.isJsxAttribute(prop) || prop.name.getText(sf) !== 'behavior' || !prop.initializer) continue
          if (ts.isStringLiteral(prop.initializer)) {
            ios = prop.initializer.text
            other = prop.initializer.text
          } else if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
            const expr = prop.initializer.expression
            if (ts.isConditionalExpression(expr)) {
              const condText = expr.condition.getText(sf).replace(/\s+/g, '')
              if (condText === "Platform.OS==='ios'" || condText === 'Platform.OS==="ios"') {
                ios = stringValue(expr.whenTrue)
                other = stringValue(expr.whenFalse)
              }
            }
          }
        }
        found.push({ ios, other })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return found
}

test('NeedsYou configures KeyboardAvoidingView with height on Android and padding on iOS', () => {
  const source = readFileSync(fileURLToPath(new URL('../screens/NeedsYou.tsx', import.meta.url)), 'utf8')
  const behaviors = keyboardAvoidingBehaviors(source)
  assert.ok(behaviors.length > 0, 'Expected NeedsYou.tsx to render a KeyboardAvoidingView')
  for (const behavior of behaviors) {
    assert.equal(behavior.ios, 'padding', 'Expected iOS KeyboardAvoidingView behavior to be padding')
    assert.equal(behavior.other, 'height', 'Expected Android KeyboardAvoidingView behavior to be height')
  }
})
