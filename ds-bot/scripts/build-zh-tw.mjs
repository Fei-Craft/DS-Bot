// Build-time OpenCC (s2twp) generator for Traditional Chinese (zh-TW).
//
//   node scripts/build-zh-tw.mjs           writes src/shared/locales/zh-tw.js
//   node scripts/build-zh-tw.mjs --check   exits 1 if zh-tw.js is stale or leaks Simplified chars
//
// Uses OpenCC `cn -> twp` (s2twp) plus curated DS Bot Taiwan terminology overrides
// so runtime code never depends on a hand-maintained Simplified->Traditional char table
// for DS Bot's own dictionary or host error tables.
// Note: `mobile/src/ui/locales/zh-tw.ts` is generated from `MOBILE_ZH` using the same
// `convertZhToTw` pipeline and verified for zero Simplified leaks in `ds-bot/test/i18n.test.js`.

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as OpenCC from 'opencc-js'
import { HOST_ERRORS, LOCAL_AGENT_HOST_ERRORS, ZH } from '../src/shared/locales/zh.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
export const ZH_TW_OUTPUT = join(PLUGIN, 'src', 'shared', 'locales', 'zh-tw.js')

const s2twp = OpenCC.Converter({ from: 'cn', to: 'twp' })
const s2t = OpenCC.Converter({ from: 'cn', to: 't' })
const t2s = OpenCC.Converter({ from: 't', to: 'cn' })

// Curated pre-conversion phrases for DS Bot domain terms where Taiwan UI
// conventions differ from generic s2twp output.
const PRE_PHRASES = [
  ['默认 Agent 预设', '預設的 Agent 預設集'],
  ['默认预设', '預設的預設集'],
  ['配置文件', '設定檔'],
  ['服务商', '供應商'],
  ['联系人', '聯絡人'],
  ['剪贴板', '剪貼簿'],
  ['文件夹', '資料夾'],
  ['快捷键', '快捷鍵'],
  ['终端机', '終端機'],
  ['全屏', '全螢幕'],
  ['屏幕', '螢幕'],
  ['窗口', '視窗'],
  ['界面', '介面'],
  ['菜单', '選單'],
  ['消息', '訊息'],
  ['鼠标', '滑鼠'],
  ['光标', '游標'],
  ['默认', '預設'],
  ['设置', '設定'],
  ['搜索', '搜尋'],
  ['链接', '連結'],
  ['粘贴', '貼上'],
  ['代码', '程式碼'],
  ['网络', '網路'],
  ['登录', '登入'],
  ['账号', '帳號'],
  ['账户', '帳戶'],
  ['刷新', '重新整理'],
  ['视频', '影片'],
  ['音频', '音訊'],
  ['发送', '傳送'],
  ['撤销', '復原'],
  ['字符', '字元'],
  ['插件', '外掛'],
  ['软件', '軟體'],
  ['硬盘', '硬碟'],
  ['磁盘', '磁碟'],
  ['内存', '記憶體'],
  ['终端', '終端機'],
  ['激活', '啟用'],
  ['归档', '封存'],
  ['只读', '唯讀'],
  ['密钥', '金鑰'],
  ['缓存', '快取'],
  ['调用', '呼叫'],
  ['信息', '資訊'],
  ['复制', '複製'],
  ['恢复', '恢復'],
  ['修复', '修復'],
  ['复原', '復原'],
  ['重复', '重複'],
  ['回复', '回覆'],
  ['答复', '答覆'],
  ['反复', '反覆'],
  ['录制', '錄製'],
  ['制作', '製作'],
  ['定制', '自訂'],
  ['自定义', '自訂'],
  ['准备', '準備'],
  ['标准', '標準'],
  ['为准', '為準'],
  ['关系', '關係'],
  ['折叠', '摺疊'],
]

// Post-conversion terminology normalization for Taiwan UI standards.
const POST_PHRASES = [
  ['賬號', '帳號'],
  ['賬戶', '帳戶'],
  ['賬單', '帳單'],
  ['貼上板', '剪貼簿'],
  ['服務器', '伺服器'],
  ['預設集集', '預設集'],
]

export const DICT_OVERRIDES = {
  // "撤销" means Undo (復原) in edit history, but Revoke (撤銷) for permissions.
  Revoke: '撤銷',
  // "项目" means Project (專案) in general, but Items (項目) for list items.
  Items: '項目',
  'Preview after': '預覽門檻',
  'View quota': '查看額度',
  'Hide quota': '收合額度',
  'Checking quota…': '正在查詢額度…',
  Quotas: '額度',
  '5h': '5 小時',
  Weekly: '每週',
  Monthly: '每月',
  'Monthly spend': '月度消費',
  Now: '現在',
  '{m}m': '{m}分',
  '{h}h': '{h}小時',
  '{h}h {m}m': '{h}小時 {m}分',
  '{d}d': '{d}天',
  '{d}d {h}h': '{d}天 {h}小時',
  Cached: '快取',
  'Refresh failed — showing cached data': '重新整理失敗，目前顯示上次快取資料',
  'Update CLI to view quota': '升級 CLI 後可查看額度',
  'Quota rate limited — try again later.': '額度查詢受限，請稍後再試。',
  'Quota is unavailable.': '額度暫時無法使用。',
  'Quota is not supported.': '不支援查詢額度。',
  'Last checked: {time}': '上次查詢：{time}',
  'Refresh quota': '重新整理額度',
  'Could not check quota.': '無法查詢額度。',
  'No quota data reported.': '未回傳額度資料。',
  'Unnamed model': '未命名模型',
  'Weekly quota': '每週額度',
  '5-hour quota': '5 小時額度',
  'Quota disabled': '額度已停用',
  'Remaining quota unknown': '剩餘額度未知',
  'Quota exhausted': '額度已用盡',
  '{percent} remaining': '剩餘 {percent}',
  'Resets: {time}': '重設時間：{time}',
}

// Characters that are valid Taiwan Standard Traditional Chinese (MOE / OpenCC twp)
// even though OpenCC `s2t` maps them to HK/classical variants (臺/羣/準/遊).
const VALID_TW_CHARS = new Set(['台', '群', '准', '游'])

/**
 * Converts a Simplified Chinese string to Taiwan Traditional Chinese via OpenCC `s2twp`
 * plus curated DS Bot phrase rules.
 */
export function convertZhToTw(text) {
  if (typeof text !== 'string' || !text) return text
  let out = text
  for (const [src, dst] of PRE_PHRASES) {
    if (out.includes(src)) out = out.replaceAll(src, dst)
  }
  out = s2twp(out)
  for (const [src, dst] of POST_PHRASES) {
    if (out.includes(src)) out = out.replaceAll(src, dst)
  }
  return out
}

/**
 * Returns any Simplified-only Han characters found in `text`.
 * A Han character is Simplified-only if OpenCC `s2t` maps it to a different character,
 * `t2s` leaves it unchanged, and it is not in `VALID_TW_CHARS`.
 */
export function findSimplifiedLeaks(text) {
  if (typeof text !== 'string' || !text) return []
  const leaks = []
  for (const ch of text) {
    if (/[\u4e00-\u9fff]/.test(ch) && !VALID_TW_CHARS.has(ch) && s2t(ch) !== ch && t2s(ch) === ch) {
      leaks.push(ch)
    }
  }
  return leaks
}

export function buildZhTwDict(sourceDict, overrides = DICT_OVERRIDES) {
  const out = {}
  for (const [key, value] of Object.entries(sourceDict)) {
    out[key] = Object.hasOwn(overrides, key) ? overrides[key] : convertZhToTw(value)
  }
  return out
}

export function buildZhTwHostErrors(pairs) {
  return pairs.map(([re, replacement]) => [re, convertZhToTw(replacement)])
}

// Minimal runtime fallback for third-party DSH plugin namespaces registered dynamically
// (e.g., `open-in-app` or `locale.resolveText`), derived from OpenCC for every Han char
// that appears in `ZH` plus common DSH UI characters.
function buildRuntimeCharMap() {
  const chars = new Set('打开关闭设置保存删除新建编辑查看复制粘贴发送取消确认搜索链接文件目录路径用户账号密码语言主题浅色深色系统默认错误警告成功失败加载请重试旧规划路线')
  for (const v of Object.values(ZH)) {
    for (const ch of v) if (/[\u4e00-\u9fff]/.test(ch)) chars.add(ch)
  }
  for (const [, tmpl] of [...HOST_ERRORS, ...LOCAL_AGENT_HOST_ERRORS]) {
    for (const ch of tmpl) if (/[\u4e00-\u9fff]/.test(ch)) chars.add(ch)
  }
  const hans = []
  const hant = []
  for (const ch of [...chars].sort()) {
    const mapped = s2t(ch)
    if (mapped !== ch && mapped.length === 1 && !VALID_TW_CHARS.has(ch)) {
      hans.push(ch)
      hant.push(mapped)
    }
  }
  return { hans: hans.join(''), hant: hant.join('') }
}

export function generateZhTwModule() {
  const dict = buildZhTwDict(ZH)
  const hostErrors = buildZhTwHostErrors(HOST_ERRORS)
  const localAgentHostErrors = buildZhTwHostErrors(LOCAL_AGENT_HOST_ERRORS)

  // Self-verify zero Simplified leaks at generation time.
  const leaks = []
  for (const [k, v] of Object.entries(dict)) {
    const found = findSimplifiedLeaks(v)
    if (found.length > 0) leaks.push(`ZH_TW[${JSON.stringify(k)}]: ${found.join('')} in ${v}`)
  }
  for (const [i, [, v]] of hostErrors.entries()) {
    const found = findSimplifiedLeaks(v)
    if (found.length > 0) leaks.push(`HOST_ERRORS_TW[${i}]: ${found.join('')} in ${v}`)
  }
  for (const [i, [, v]] of localAgentHostErrors.entries()) {
    const found = findSimplifiedLeaks(v)
    if (found.length > 0) leaks.push(`LOCAL_AGENT_HOST_ERRORS_TW[${i}]: ${found.join('')} in ${v}`)
  }
  if (leaks.length > 0) {
    throw new Error(`zh-TW generation leaked Simplified characters:\n${leaks.slice(0, 20).join('\n')}`)
  }

  const { hans, hant } = buildRuntimeCharMap()
  const formatPairs = (pairs) => pairs
    .map(([re, tmpl]) => `  [${re.toString()}, ${JSON.stringify(tmpl)}],`)
    .join('\n')

  return [
    '// Generated by `node scripts/build-zh-tw.mjs` using OpenCC (s2twp) + curated overrides.',
    '// Do not edit by hand; update `src/shared/locales/zh.js` or `scripts/build-zh-tw.mjs` and rebuild.',
    '',
    `export const ZH_TW = ${JSON.stringify(dict, null, 2)}`,
    '',
    'export const HOST_ERRORS_TW = [',
    formatPairs(hostErrors),
    ']',
    '',
    'export const LOCAL_AGENT_HOST_ERRORS_TW = [',
    formatPairs(localAgentHostErrors),
    ']',
    '',
    '// Lightweight runtime fallback used only for dynamically registered third-party DSH plugin',
    '// namespaces and `locale.resolveText` objects that do not ship their own `zh-TW` table.',
    `const RUNTIME_OVERRIDES = ${JSON.stringify(DICT_OVERRIDES)}`,
    `const RUNTIME_PHRASES = ${JSON.stringify(PRE_PHRASES)}`,
    `const RUNTIME_HANS = ${JSON.stringify(hans)}`,
    `const RUNTIME_HANT = ${JSON.stringify(hant)}`,
    'const RUNTIME_CHAR_MAP = new Map()',
    'for (let i = 0; i < RUNTIME_HANS.length; i++) RUNTIME_CHAR_MAP.set(RUNTIME_HANS[i], RUNTIME_HANT[i])',
    '',
    'export function toTraditional(text) {',
    "  if (typeof text !== 'string' || !text) return text",
    '  let out = text',
    '  for (const [src, dst] of RUNTIME_PHRASES) {',
    '    if (out.includes(src)) out = out.replaceAll(src, dst)',
    '  }',
    "  let res = ''",
    '  for (const ch of out) res += RUNTIME_CHAR_MAP.get(ch) ?? ch',
    '  return res',
    '}',
    '',
    'export function convertDict(dict) {',
    '  const out = {}',
    '  for (const [k, v] of Object.entries(dict)) out[k] = Object.hasOwn(RUNTIME_OVERRIDES, k) ? RUNTIME_OVERRIDES[k] : toTraditional(v)',
    '  return out',
    '}',
    '',
    'export function convertHostErrors(pairs) {',
    '  return pairs.map(([re, replacement]) => [re, toTraditional(replacement)])',
    '}',
    '',
  ].join('\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const next = generateZhTwModule()
  if (process.argv.includes('--check')) {
    let current = null
    try { current = readFileSync(ZH_TW_OUTPUT, 'utf8') } catch { /* missing counts as stale */ }
    if (current !== next) {
      console.error('src/shared/locales/zh-tw.js is stale: run `npm run build` in ds-bot and commit the result')
      process.exit(1)
    }
  } else {
    let current = null
    try { current = readFileSync(ZH_TW_OUTPUT, 'utf8') } catch { /* missing file will be created */ }
    if (current !== next) writeFileSync(ZH_TW_OUTPUT, next)
  }
}
