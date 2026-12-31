import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RADII, checks, findFocusOutlineViolations, findStyles, findUnreplacedFocusOutlines, lowered, readDebt } from '../scripts/style-debt.mjs'

const found = findStyles()
const debt = readDebt()

// One line per file and value whose count differs from test/style-debt.json.
function drift(kind) {
  const lines = []
  for (const file of new Set([...Object.keys(found[kind]), ...Object.keys(debt[kind] ?? {})])) {
    const now = found[kind][file] ?? {}
    const was = debt[kind]?.[file] ?? {}
    for (const value of new Set([...Object.keys(now), ...Object.keys(was)])) {
      const more = (now[value] ?? 0) - (was[value] ?? 0)
      if (more > 0) lines.push(`src/client/${file}: ${value}, ${more} new`)
      if (more < 0) lines.push(`src/client/${file}: ${value}, ${-more} gone; run node scripts/style-debt.mjs --write`)
    }
  }
  return lines
}

function check(kind, advice) {
  const lines = drift(kind)
  assert.equal(lines.length, 0, `${lines.join('\n')}\n${advice}`)
}

test('colors come from the --bt-* variables', () => {
  check('colors', 'Use a --bt-* variable. A new color becomes a variable first, in themes.js or in the base sheet of styles.js.')
})

test('corner radii stay on the steps', () => {
  check('radii', `Round corners with one of ${RADII.join(' ')}, or with a variable.`)
})

test('springs come from springs.js', () => {
  check('springs', 'Use a spring that springs.js exports, or add the new one there.')
})

test('stylesheet curves stay frozen', () => {
  check('curves', 'Use a SPRING_* constant from motion.js (or ease/ease-out) instead of raw cubic-bezier() in CSS.')
})

test('!important counts only ever go down', () => {
  check('importants', 'Remove the !important instead of adding one; the counts in test/style-debt.json are a freeze, not a budget.')
})

test('z-index comes from the LAYER ladder', () => {
  check('layerSpecks', 'Use a --bt-z-* token from ui/layers.js instead of a numeric z-index >= 45.')
})

test('the checks catch what they look for and pass what they allow', () => {
  assert.deepEqual(checks.colors('x.js', '.a{color:#12AB56;background:rgba(1, 2, 3, .5);box-shadow:0 1px 2px rgba(0,0,0,.1)}'), ['#12ab56', 'rgba(1,2,3,.5)'])
  assert.deepEqual(checks.colors('x.js', '.a{border:1px solid Red;fill:oklch(60% .2 20);stroke:currentColor;color:var(--bt-green)}'), ['oklch(60% .2 20)', 'red'])
  assert.deepEqual(checks.colors('x.js', "const bot = { color: 'gray' }"), [])
  assert.deepEqual(checks.colors('styles.js', 'body{--bt-x:#fff}\nbody[data-ds-dark-theme]{--bt-x:white}'), [])
  assert.deepEqual(checks.colors('styles.js', '.a{--bt-x:#fff}'), ['#fff'])
  assert.deepEqual(checks.colors('x.js', 'body{--bt-x:#fff}'), ['#fff'])
  assert.deepEqual(checks.colors('x.js', '.m{mask-image:linear-gradient(to top,transparent,#000 calc(100% - 8px))}'), [])
  assert.deepEqual(checks.colors('x.js', '<mask id="m"><g stroke="#000"/></mask><g fill="#000"/>'), ['#000'])
  assert.deepEqual(checks.colors('x.js', '.a{background:linear-gradient(#000,#fff)}'), ['#000', '#fff'])
  assert.deepEqual(checks.colors('themes.js', "const ink = '#123456'"), [])
  assert.deepEqual(checks.radii('x.js', '.a{border-radius:12px 9px;border-top-left-radius:5px!important}'), ['9px', '5px'])
  assert.deepEqual(checks.radii('x.js', "h('i', { style: { borderRadius: 999 } }), h('b', { style: { 'borderRadius': 7 } })"), ['7px'])
  assert.deepEqual(checks.radii('x.js', "node.style.borderRadius = '3px'; node.style.setProperty('border-radius', '5px')"), ['3px', '5px'])
  assert.deepEqual(checks.radii('x.js', '.a{border-radius:var(--r, 3px) 50%}'), [])
  assert.deepEqual(checks.springs('x.js', 'const GLIDE = springEasing(\n  1000,\n  63,\n)'), ['springEasing(1000,63,)'])
  assert.deepEqual(checks.springs('springs.js', 'export const SPRING = springEasing(400, 31.2)'), [])
  assert.deepEqual(checks.curves('app/ui/src/app.css', '.a{transition:transform .2s cubic-bezier(.2,0,0,1)}'), ['cubic-bezier(.2,0,0,1)'])
  assert.deepEqual(checks.curves('x.js', 'const s = "cubic-bezier(.2,0,0,1)"'), [])
  assert.deepEqual(checks.importants('x.js', '.a{color:red!important;top:0 !important}'), ['!important', '!important'])
  assert.deepEqual(checks.layerSpecks('app/ui/src/app.css', '.a{z-index:90}'), ['z-index:90'])
  assert.deepEqual(checks.layerSpecks('app/ui/src/app.css', '.a{z-index:var(--bt-z-lightbox)}'), [])
  assert.deepEqual(checks.layerSpecks('x.js', 'const s = { zIndex: 1100 }'), ['zIndex:1100'])
  assert.deepEqual(checks.layerSpecks('ui/layers.js', 'z-index:1000'), [])
})

test('--write only lowers the list', () => {
  const listed = { colors: { 'a.js': { '#111': 2, '#222': 1 }, 'b.js': { '#333': 1 } }, radii: {}, springs: {} }
  const now = { colors: { 'a.js': { '#111': 1, '#444': 3 }, 'c.js': { '#555': 1 } }, radii: { 'a.js': { '9px': 1 } }, springs: {} }
  assert.deepEqual(lowered(listed, now), { colors: { 'a.js': { '#111': 1 } }, radii: {}, springs: {} })
})

test('interactive selectors keep a visible focus indicator', () => {
  const violations = findFocusOutlineViolations()
  assert.equal(
    violations.length,
    0,
    `${violations.join('\n')}\nKeep a visible :focus-visible or wrapper :has(:focus-visible)/:focus-within indicator when removing outline.`,
  )
})

test('focus outline guard catches unreplaced resets, invisible values, and scoped fallbacks', () => {
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo input{outline:none}'), ['.bt-foo input'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:0}'), ['.bt-foo-input'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:0px}'), ['.bt-foo-input'])
  assert.deepEqual(findUnreplacedFocusOutlines('input.bt-bar:focus{outline:none}'), ['input.bt-bar:focus'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input:focus-visible{outline:0px}'), ['.bt-foo-input', '.bt-foo-input:focus-visible'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input:focus-visible{outline:0px solid var(--bt-accent)}'), ['.bt-foo-input', '.bt-foo-input:focus-visible'])
  // Zero-alpha colors and zero-geometry shadows must not pass as visible replacements.
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input:focus-visible{outline-color:rgba(0,0,0,0)}'), ['.bt-foo-input', '.bt-foo-input:focus-visible'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input:focus-visible{background-color:rgb(0 0 0 / 0)}'), ['.bt-foo-input'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input:focus-visible{background:#00000000}'), ['.bt-foo-input'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input:focus-visible{box-shadow:0 0 0 0 var(--bt-accent)}'), ['.bt-foo-input'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input:focus-visible{box-shadow:0 0 0 2px rgba(0,0,0,0)}'), ['.bt-foo-input'])
  // border-color alone is invisible when the base rule sets border: 0.
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{border:0;outline:none}.bt-foo-input:focus-visible{border-color:var(--bt-accent)}'), ['.bt-foo-input'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{border:1px solid var(--bt-line);outline:none}.bt-foo-input:focus-visible{border-color:var(--bt-accent)}'), [])
  // Dark-theme or @supports-not / forced-colors rules cannot mask a missing default-theme focus style.
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}body[data-ds-dark-theme] .bt-foo-input:focus-visible{outline:2px solid var(--bt-accent)}'), ['.bt-foo-input'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}@supports not selector(:has(*)){.bt-foo-input:focus-visible{outline:2px solid var(--bt-accent)}}'), ['.bt-foo-input'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}@media (forced-colors:active){.bt-foo-input:focus-visible{outline:2px solid Highlight}}'), ['.bt-foo-input'])
  // Nested CSS rules and keyboard-modality gated rules are parsed accurately.
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none;&:focus-visible{outline:2px solid var(--bt-accent)}}'), [])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo input{outline:none}html[data-bt-kbd] .bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}'), [])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{/* outline:none */}'), [])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-dialog{outline:none}'), [])
  // JS/JSX regex literals containing quotes or backticks must not swallow subsequent CSS template literals.
  assert.deepEqual(
    findUnreplacedFocusOutlines('const re = /"/g; const re2 = /[*_`~]+/g;\nconst CSS = `.bt-foo-input{outline:none}`', { isJs: true }),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('const re = /"/g; const re2 = /`([^`]+)`/g; const El = () => <div />;\nconst CSS = `.bt-foo-input{outline:none}`', { isJs: true }),
    ['.bt-foo-input'],
  )
  // Interactive `-field` inputs and `.bt-sel-menu` listboxes must be checked.
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-annotation-field:focus{outline:none}'), ['.bt-annotation-field:focus'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-annotation{border:1px solid var(--bt-line)}.bt-annotation:focus-within{border-color:var(--bt-accent)}.bt-annotation-field:focus{outline:none}'), [])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-sel-menu:focus,.bt-sel-menu:focus-visible{outline:none}'), ['.bt-sel-menu:focus', '.bt-sel-menu:focus-visible'])
  // A focus ring on a descendant must not count as a replacement for the input itself.
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input:focus .icon{outline:2px solid var(--bt-accent)}'), ['.bt-foo-input'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input .icon:focus{outline:2px solid var(--bt-accent)}'), ['.bt-foo-input'])
  assert.deepEqual(findUnreplacedFocusOutlines('.bt-foo input{outline:none}.bt-foo:has(input:focus-visible) .icon{outline:2px solid var(--bt-accent)}'), ['.bt-foo input'])
  // Template interpolations must not glue digits onto selectors or hide static const resets,
  // and an unclosed comment in an earlier template must not swallow later CSS chunks.
  assert.deepEqual(
    findUnreplacedFocusOutlines('const CSS = `.bt-input${suffix}{outline:none}`', { isJs: true }),
    ['.bt-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('const decl = "outline:none"; const CSS = `.bt-foo-input{${decl}}`', { isJs: true }),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('const prop = "outline"; const CSS = `.bt-foo-input{${prop}:none}`', { isJs: true }),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('const broken = `/* unclosed`; const CSS = `.bt-foo-input{outline:none}`', { isJs: true }),
    ['.bt-foo-input'],
  )
  // Sibling combinators (+ / ~) must not treat a preceding sibling as a :focus-within ancestor.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-label + .bt-input{outline:none}.bt-label:focus-within{outline:2px solid var(--bt-accent)}'),
    ['.bt-label + .bt-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-label ~ .bt-input{outline:none}.bt-label:focus-within{outline:2px solid var(--bt-accent)}'),
    ['.bt-label ~ .bt-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-wrap > .bt-label + .bt-input{outline:none}.bt-wrap:focus-within{outline:2px solid var(--bt-accent)}'),
    [],
  )
  // directMatch must not cross unrelated ancestor scopes or element types sharing a class.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.dsb-login input.bt-input{outline:none}.dsb-settings .bt-input:focus-visible{outline:2px solid var(--bt-accent)}'),
    ['.dsb-login input.bt-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.card select.bt-input{outline:none}button.bt-input:focus-visible{outline:2px solid var(--bt-accent)}'),
    ['.card select.bt-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.dsb-login .bt-input{outline:none}.bt-input:focus-visible{outline:2px solid var(--bt-accent)}'),
    [],
  )
  // Zero-border inputs must also fail when outline:none is declared on :focus/:focus-visible or border:0 is on a covering rule.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{border:0}.bt-foo-input:focus-visible{outline:none;border-color:var(--bt-accent)}'),
    ['.bt-foo-input:focus-visible'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('input{border:0}.bt-foo input{outline:none}.bt-foo input:focus-visible{border-color:var(--bt-accent)}'),
    ['.bt-foo input'],
  )
  // Same-rule overrides, outline-style/outline-width resets, and lone outline-color must be caught.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input:focus-visible{outline:2px solid var(--bt-accent);outline:none}'),
    ['.bt-foo-input:focus-visible'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input:focus-visible{outline-style:none}'),
    ['.bt-foo-input:focus-visible'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input:focus-visible{outline-width:0}'),
    ['.bt-foo-input:focus-visible'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input:focus-visible{outline-color:var(--bt-accent)}'),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input:focus-visible{outline-style:solid;outline-width:2px;outline-color:var(--bt-accent)}'),
    [],
  )
  // Unrelated :has() inner selectors must not mask missing focus rings for another control.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo input{outline:none}.bt-foo:has(button:focus-visible){outline:2px solid var(--bt-accent)}'),
    ['.bt-foo input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo input{outline:none}:where(html[data-bt-kbd]) .bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}'),
    [],
  )
  // Modality-gated replacements must not pass in runtimes that do not install installFocusModality().
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo input{outline:none}:where(html[data-bt-kbd]) .bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}', { allowModality: false }),
    ['.bt-foo input'],
  )
  // JSX closing tags (</tag>) must not trigger false regex literals in the fallback scanner,
  // while arrow functions returning regex literals still skip quotes cleanly.
  assert.deepEqual(
    findUnreplacedFocusOutlines('const El = () => <span>hi</span>; const CSS = `.bt-foo-input{outline:none}`', { isJs: true }),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('const fn = () => /"/g; const El = () => <span>ok</span>; const CSS = `.bt-foo-input{outline:none}`', { isJs: true }),
    ['.bt-foo-input'],
  )
  // Escaped newlines in template literals use cooked values so adjacent selectors are preserved.
  assert.deepEqual(
    findUnreplacedFocusOutlines('const CSS = `.bt-foo-\\\ninput{outline:none}`', { isJs: true }),
    ['.bt-foo-input'],
  )
  // border: 0 sets both border-width: 0 and border-style: none; setting only one on focus stays invisible.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{border:0;outline:none}.bt-foo-input:focus-visible{border-width:2px;border-color:var(--bt-accent)}'),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{border:0;outline:none}.bt-foo-input:focus-visible{border-style:solid;border-color:var(--bt-accent)}'),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{border:0;outline:none}.bt-foo-input:focus-visible{border-width:2px;border-style:solid;border-color:var(--bt-accent)}'),
    [],
  )
  // Base outline: 0 leaves outline-width: 0, so outline-style: solid alone on focus is still invisible.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{outline:0}.bt-foo-input:focus-visible{outline-style:solid}'),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{outline:0}.bt-foo-input:focus-visible{outline-style:solid;outline-width:2px}'),
    [],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{outline:none}.bt-foo-input:focus-visible{outline-style:solid}'),
    [],
  )
  // Cascade order and specificity: earlier or lower-specificity outline rules must not satisfy a stronger/later reset.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-input:focus-visible{outline:2px solid var(--bt-accent)}.bt-card .bt-input:focus-visible{outline:none}'),
    ['.bt-card .bt-input:focus-visible'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-input:focus-visible{outline:2px solid var(--bt-accent)}.bt-input:focus-visible{outline:none}'),
    ['.bt-input:focus-visible'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.dsb-login input.bt-input{outline:none}.bt-input:focus-visible{outline:2px solid var(--bt-accent)}'),
    ['.dsb-login input.bt-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-card .bt-input:focus-visible{outline:none}:where(html[data-bt-kbd]) .bt-card .bt-input:focus-visible{outline:2px solid var(--bt-accent)}'),
    [],
  )
  // JSX text apostrophes must not enter string mode and swallow later CSS template literals.
  assert.deepEqual(
    findUnreplacedFocusOutlines("const El = () => <p>Don't</p>; const CSS = `.bt-foo-input{outline:none}`; const x = 'a'", { isJs: true }),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines("const El = () => <p>Don't</p>\nconst CSS = `.bt-foo-input{outline:none}`", { isJs: true }),
    ['.bt-foo-input'],
  )
  // Disjoint restricted scopes must not satisfy each other.
  assert.deepEqual(
    findUnreplacedFocusOutlines('@media (max-width:768px){.bt-foo-input:focus-visible{outline:none}}@media (forced-colors:active){.bt-foo-input:focus-visible{outline:2px solid Highlight}}'),
    ['.bt-foo-input:focus-visible'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('body[data-ds-dark-theme] .bt-foo-input:focus-visible{outline:none}@supports not selector(:has(*)){.bt-foo-input:focus-visible{outline:2px solid var(--bt-accent)}}'),
    ['body[data-ds-dark-theme] .bt-foo-input:focus-visible'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('@media (max-width:768px){.bt-foo-input:focus-visible{outline:none}.bt-foo-input:focus-visible{outline:2px solid var(--bt-accent)}}'),
    [],
  )
  // Wrapper :focus-within/:has() replacements must match the ancestor prefix of the reset selector.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.panel-a .bt-foo input{outline:none}.panel-b .bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}'),
    ['.panel-a .bt-foo input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.panel-a .bt-foo input{outline:none}.panel-b .bt-foo:focus-within{outline:2px solid var(--bt-accent)}'),
    ['.panel-a .bt-foo input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.panel-a .bt-foo input{outline:none}.panel-a .bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}'),
    [],
  )
  // Nested equal-specificity override must preserve parent-before-child cascade order.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input:focus-visible{outline:none;:where(html[data-bt-kbd]) &{outline:2px solid var(--bt-accent)}}'),
    [],
  )
  // :focus-within resets with non-outline styles must not be skipped by the :focus/:focus-visible early continue.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input:focus-within{outline:none;background:var(--bt-hover)}'),
    ['.bt-foo-input:focus-within'],
  )
  // Attribute-constrained focus rules must not satisfy unconstrained resets.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-input{outline:none}.bt-input[disabled]:focus-visible{outline:2px solid var(--bt-accent)}'),
    ['.bt-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-input[data-foo="bar"]{outline:none}.bt-input[data-foo=bar]:focus-visible{outline:2px solid var(--bt-accent)}'),
    [],
  )
  // Opt-in modality selector works even in standalone runtimes without installFocusModality (allowModality: false).
  assert.deepEqual(
    findUnreplacedFocusOutlines('.dvui-root .dvui-input:focus-visible{outline:none}:where(html:not([data-bt-modality]), html[data-bt-kbd]) .dvui-root .dvui-input:focus-visible{outline:2px solid var(--bt-accent)}', { allowModality: false }),
    [],
  )
  // Earlier/lower-specificity non-outline focus rules must not satisfy a stronger/later reset.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-input:focus-visible{background:var(--bt-hover)}.bt-card .bt-input:focus-visible{outline:none;background:none}'),
    ['.bt-card .bt-input:focus-visible'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-input:focus-visible{box-shadow:0 0 0 2px var(--bt-accent)}.bt-input:focus-visible{outline:none;box-shadow:none}'),
    ['.bt-input:focus-visible'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-card .bt-input:focus-visible{outline:none}.bt-card .bt-input:focus-visible{box-shadow:0 0 0 2px var(--bt-accent)}'),
    [],
  )
  // @container and Media Queries Level 4 range/height queries are restricted scopes.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{outline:none}@container (min-width:400px){.bt-foo-input:focus-visible{outline:2px solid var(--bt-accent)}}'),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{outline:none}@media (width < 768px){.bt-foo-input:focus-visible{outline:2px solid var(--bt-accent)}}'),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{outline:none}@media (768px <= width){.bt-foo-input:focus-visible{outline:2px solid var(--bt-accent)}}'),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input{outline:none}@media (max-height:600px){.bt-foo-input:focus-visible{outline:2px solid var(--bt-accent)}}'),
    ['.bt-foo-input'],
  )
  // Invisible focus outlines (transparent/zero-alpha) without outline:none/0 must be caught unless a visible fallback or replacement exists.
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input:focus-visible{outline:2px solid transparent}'),
    ['.bt-foo-input:focus-visible'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input:focus-visible{outline-color:transparent}'),
    ['.bt-foo-input:focus-visible'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input:focus-visible{outline:2px solid transparent;border:1px solid var(--bt-accent);box-shadow:0 0 0 2px var(--bt-accent)}'),
    [],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.bt-foo-input:focus-visible{outline:2px solid transparent}:where(html[data-bt-kbd]) .bt-foo-input:focus-visible{outline:2px solid var(--bt-accent)}'),
    [],
  )
  // :is() / :where() reset selectors must expand every branch and require replacements for all interactive branches.
  assert.deepEqual(
    findUnreplacedFocusOutlines(':is(.bt-foo-input, .bt-card){outline:none}'),
    [':is(.bt-foo-input,.bt-card)'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.panel :is(.bt-a-input, .bt-b-input){outline:none}.bt-a-input:focus-visible{outline:2px solid var(--bt-accent)}'),
    ['.panel :is(.bt-a-input,.bt-b-input)'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines('.panel :is(.bt-a-input, .bt-b-input){outline:none}.bt-a-input:focus-visible,.bt-b-input:focus-visible{outline:2px solid var(--bt-accent)}'),
    [],
  )
  // JS CSS extraction must not substitute non-top-level or lexically shadowed const strings.
  assert.deepEqual(
    findUnreplacedFocusOutlines(`
      function unrelated() { const cls = '.bt-foo-input:focus-visible{outline:2px solid var(--bt-accent)}' }
      const CSS = \`.bt-foo-input{outline:none}\${cls}\`
    `, { isJs: true }),
    ['.bt-foo-input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines(`
      const extra = '.bt-foo-input:focus-visible{outline:2px solid var(--bt-accent)}'
      function render(extra) { return \`.bt-foo-input{outline:none}\${extra}\` }
    `, { isJs: true }),
    ['.bt-foo-input'],
  )
  // JSX fallback scanner must skip strings, comments, regexes, and nested templates with braces inside ${...}.
  assert.deepEqual(
    findUnreplacedFocusOutlines(`
      const el = <div>hi</div>
      const CSS = \`\${obj['}'] + /* } */ (/\\}/g.test(x) ? \`}\` : '')}.bt-foo-input{outline:none}\`
    `, { isJs: true }),
    ['.bt-foo-input'],
  )
  // Container :has(:focus-visible) / :focus-within replacements overridden by later or higher-specificity resets must fail.
  assert.deepEqual(
    findUnreplacedFocusOutlines(
      '.bt-foo input{outline:none}.bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}.bt-foo:has(input:focus-visible){outline:none}',
    ),
    ['.bt-foo input', '.bt-foo:has(input:focus-visible)'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines(
      '.bt-foo input{outline:none}.bt-foo:focus-within{outline:2px solid var(--bt-accent)}.bt-foo:focus-within{outline:none}',
    ),
    ['.bt-foo input'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines(
      '.bt-foo input{outline:none}.bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}.wrap .bt-foo:has(input:focus-visible){outline:none}',
    ),
    ['.wrap .bt-foo:has(input:focus-visible)'],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines(
      '.bt-foo input{outline:none}.bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}.bt-foo:has(input:focus-visible){outline-color:transparent}',
    ),
    ['.bt-foo input', '.bt-foo:has(input:focus-visible)'],
  )
  // Overriding container outline with a visible non-outline indicator or restoring it later still passes.
  assert.deepEqual(
    findUnreplacedFocusOutlines(
      '.bt-foo input{outline:none}.bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}.bt-foo:has(input:focus-visible){outline:none;box-shadow:0 0 0 2px var(--bt-accent)}',
    ),
    [],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines(
      '.bt-foo input{outline:none}.bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}.bt-foo:has(input:focus-visible){outline:none}.bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}',
    ),
    [],
  )
  // A :has(textarea:focus-visible) reset must not cancel a :has(input:focus-visible) replacement, nor replace a :has(input:focus-visible) reset.
  assert.deepEqual(
    findUnreplacedFocusOutlines(
      '.bt-foo input{outline:none}.bt-foo:has(input:focus-visible){outline:2px solid var(--bt-accent)}.bt-foo:has(textarea:focus-visible){outline:none;box-shadow:0 0 0 2px var(--bt-accent)}',
    ),
    [],
  )
  assert.deepEqual(
    findUnreplacedFocusOutlines(
      '.bt-foo:has(input:focus-visible){outline:none}.bt-foo:has(textarea:focus-visible){outline:2px solid var(--bt-accent)}',
    ),
    ['.bt-foo:has(input:focus-visible)'],
  )
})
