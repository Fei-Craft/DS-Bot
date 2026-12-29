import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { SHELL_CSS } from '../../src/client/styles.js'

const fixture = () => `<!doctype html><html>
<head><style>${SHELL_CSS}</style></head>
<body>
  <div class="bt-leftcol" data-left="open" style="width:264px">
    <div class="bt-side">
      <div class="bt-tile-wrap">
        <button type="button" class="bt-tile" id="tile">
          <span class="bt-mark" style="width:60px;height:60px;display:inline-block"></span>
          <span class="bt-tile-name bt-tile-name-cli" id="tile-name">
            <span class="bt-row-title" id="tile-title">Very Long Autonomous Engineering Main Bot Name</span>
            <svg class="bt-agent-badge" id="tile-badge" width="13" height="13" style="flex-shrink:0;margin-left:0"><rect width="13" height="13"/></svg>
          </span>
          <span class="bt-chip">Lead</span>
        </button>
      </div>
      <div class="bt-list">
        <button type="button" class="bt-row" id="short-role-row">
          <span class="bt-mark" style="width:36px;height:36px;flex:none;display:inline-block"></span>
          <span class="bt-row-body">
            <span class="bt-row-name">
              <span class="bt-row-title" id="short-name">Coder</span>
              <svg class="bt-agent-badge" id="short-badge" width="15" height="15" style="flex-shrink:0;margin-left:0"><rect width="15" height="15"/></svg>
              <span class="bt-tag bt-row-role" id="short-role">QA</span>
            </span>
          </span>
        </button>
        <button type="button" class="bt-row" id="long-role-row">
          <span class="bt-mark" style="width:36px;height:36px;flex:none;display:inline-block"></span>
          <span class="bt-row-body">
            <span class="bt-row-name">
              <span class="bt-row-title" id="long-role-name">Researcher</span>
              <svg class="bt-agent-badge" id="long-role-badge" width="15" height="15" style="flex-shrink:0;margin-left:0"><rect width="15" height="15"/></svg>
              <span class="bt-tag bt-row-role" id="long-role">Quarterly audit reviewer</span>
            </span>
          </span>
        </button>
        <button type="button" class="bt-row" id="both-long-row">
          <span class="bt-mark" style="width:36px;height:36px;flex:none;display:inline-block"></span>
          <span class="bt-row-body">
            <span class="bt-row-name">
              <span class="bt-row-title" id="both-long-name">Super Long Autonomous Coding Specialist</span>
              <svg class="bt-agent-badge" id="both-long-badge" width="15" height="15" style="flex-shrink:0;margin-left:0"><rect width="15" height="15"/></svg>
              <span class="bt-tag bt-row-role" id="both-long-role">Quarterly audit reviewer</span>
            </span>
          </span>
        </button>
      </div>
    </div>
  </div>
</body></html>`

test('CLI Bot sidebar rows and Main Bot tile preserve badge width, keep short roles intrinsic, and shrink long roles before truncating names', async t => {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  let browser
  try {
    browser = await chromium.launch({ headless: true, executablePath })
      .catch(error => { if (executablePath) throw error; return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error }) })
  } catch (error) {
    if (!process.env.CI && !executablePath && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the sidebar bot identity layout test')
      return
    }
    throw error
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    await page.setContent(fixture())
    const metrics = await page.evaluate(() => {
      const measure = id => {
        const el = document.getElementById(id)
        const rect = el.getBoundingClientRect()
        return {
          width: rect.width,
          right: rect.right,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          clipped: el.scrollWidth > el.clientWidth + 1,
        }
      }
      return {
        tile: measure('tile'),
        tileName: measure('tile-name'),
        tileTitle: measure('tile-title'),
        tileBadge: measure('tile-badge'),
        shortRole: measure('short-role'),
        shortBadge: measure('short-badge'),
        longRoleName: measure('long-role-name'),
        longRole: measure('long-role'),
        longRoleBadge: measure('long-role-badge'),
        bothLongName: measure('both-long-name'),
        bothLongRole: measure('both-long-role'),
        bothLongBadge: measure('both-long-badge'),
      }
    })

    // Main Bot tile: long name truncates cleanly while keeping the 13px CLI badge unclipped inside the tile.
    assert.equal(metrics.tileTitle.clipped, true, 'long Main Bot tile name truncates with ellipsis')
    assert.ok(Math.abs(metrics.tileBadge.width - 13) < 0.5, `tile badge keeps 13px width (got ${metrics.tileBadge.width})`)
    assert.ok(metrics.tileBadge.right <= metrics.tile.right + 0.5, 'tile badge stays inside .bt-tile bounds')

    // Short CLI role (`QA`) uses intrinsic width via calc-size() instead of stretching to 40px.
    assert.ok(metrics.shortRole.width > 0 && metrics.shortRole.width < 32, `short role stays intrinsic (${metrics.shortRole.width}px)`)
    assert.equal(metrics.shortRole.clipped, false, 'short role is not clipped')
    assert.ok(Math.abs(metrics.shortBadge.width - 15) < 0.5)

    // Moderate name + long 24-char role at SIDEBAR_MIN (264px): role shrinks first while name stays intact.
    assert.equal(metrics.longRoleName.clipped, false, 'moderate Bot name stays untruncated while long role gives way')
    assert.equal(metrics.longRole.clipped, true, 'long role truncates first')
    assert.ok(metrics.longRole.width >= 39.5 && metrics.longRole.width <= 96.5, `long role stays in [40, 96]px (${metrics.longRole.width}px)`)
    assert.ok(Math.abs(metrics.longRoleBadge.width - 15) < 0.5)

    // Long name + long role at 264px: role reaches its 40px readable stub, name also truncates, badge stays 15px.
    assert.equal(metrics.bothLongName.clipped, true, 'very long name truncates with ellipsis')
    assert.equal(metrics.bothLongRole.clipped, true, 'long role truncates with ellipsis')
    assert.ok(metrics.bothLongRole.width >= 39.5 && metrics.bothLongRole.width <= 42, `role settles at ~40px stub (${metrics.bothLongRole.width}px)`)
    assert.ok(Math.abs(metrics.bothLongBadge.width - 15) < 0.5, `row badge keeps 15px width (${metrics.bothLongBadge.width}px)`)
  } finally {
    await browser.close()
  }
})
