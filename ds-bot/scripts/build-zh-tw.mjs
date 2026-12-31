// Build-time OpenCC (s2twp) generator for Traditional Chinese (zh-TW).
//
//   node scripts/build-zh-tw.mjs           writes src/shared/locales/zh-tw.js and mobile/src/ui/locales/zh-tw.ts
//   node scripts/build-zh-tw.mjs --check   exits 1 if either file is stale or leaks Simplified chars
//
// Uses OpenCC `cn -> twp` (s2twp) plus curated DS Bot Taiwan terminology overrides.
// `src/shared/locales/zh-tw.js` emits a compact runtime converter + exact delta table
// derived from `./zh.js`, keeping `ds-bot/client.js` small while guaranteeing 100%
// bit-for-bit parity with OpenCC `s2twp` output.
// `mobile/src/ui/locales/zh-tw.ts` is generated from `MOBILE_ZH` in `mobile/src/ui/i18n.ts`
// using the exact same `buildZhTwDict` pipeline and verified in `--check` and `test/i18n.test.js`.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import * as OpenCC from 'opencc-js'
import { HOST_ERRORS, LOCAL_AGENT_HOST_ERRORS, ZH } from '../src/shared/locales/zh.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const REPO_ROOT = dirname(PLUGIN)
export const ZH_TW_RUNTIME_OUTPUT = join(PLUGIN, 'src', 'shared', 'locales', 'zh-tw-runtime.js')
export const ZH_TW_OUTPUT = join(PLUGIN, 'src', 'shared', 'locales', 'zh-tw.js')
export const MOBILE_ZH_SOURCE = join(REPO_ROOT, 'mobile', 'src', 'ui', 'i18n.ts')
export const MOBILE_ZH_TW_OUTPUT = join(REPO_ROOT, 'mobile', 'src', 'ui', 'locales', 'zh-tw.ts')

const s2twp = OpenCC.Converter({ from: 'cn', to: 'twp' })
const s2t = OpenCC.Converter({ from: 'cn', to: 't' })
const t2s = OpenCC.Converter({ from: 't', to: 'cn' })

// Curated pre-conversion phrases for unambiguous DS Bot domain terms and Taiwan UI
// vocabulary (shared by both build-time OpenCC conversion and runtime fallback).
// Polysemous words (撤销/项目/后台/异常/接口/审核/队列) are intentionally omitted
// here so OpenCC `s2twp` or explicit `DICT_OVERRIDES` handle them by context.
// For `通过`, pass/approve compounds (`已通过`/`全部通过`/`未通过`/`通过的`/etc.) are
// converted to `通過` before the remaining via/through `通过 → 透過` rule runs.
const PRE_PHRASES = [
  ['默认 Agent 预设集合', '預設的 Agent 預設集合'],
  ['默认 Agent 预设集', '預設的 Agent 預設集'],
  ['默认 Agent 预设', '預設的 Agent 預設集'],
  ['默认预设集合', '預設的預設集合'],
  ['默认预设集', '預設的預設集'],
  ['默认预设', '預設的預設集'],
  ['配置文件', '設定檔'],
  ['允许的对象', '允許的對象'],
  ['对话对象', '對話對象'],
  ['服务商', '供應商'],
  ['联系人', '聯絡人'],
  ['剪贴板', '剪貼簿'],
  ['粘贴板', '剪貼簿'],
  ['板子', '板子'],
  ['板面', '板面'],
  ['板块', '板塊'],
  ['板材', '板材'],
  ['文件夹', '資料夾'],
  ['快捷键', '快捷鍵'],
  ['终端机', '終端機'],
  ['二维码', 'QR Code'],
  ['标签页', '分頁'],
  ['标签', '標籤'],
  ['书签', '書籤'],
  ['签名', '簽名'],
  ['签收', '簽收'],
  ['签署', '簽署'],
  ['签字', '簽字'],
  ['签约', '簽約'],
  ['签发', '簽發'],
  ['签到', '簽到'],
  ['签章', '簽章'],
  ['签证', '簽證'],
  ['签核', '簽核'],
  ['签呈', '簽呈'],
  ['签注', '簽註'],
  ['牙签', '牙籤'],
  ['抽签', '抽籤'],
  ['求签', '求籤'],
  ['签筒', '籤筒'],
  ['竹签', '竹籤'],
  ['签诗', '籤詩'],
  ['签文', '籤文'],
  ['签条', '籤條'],
  ['请求', '請求'],
  ['要求', '要求'],
  ['央求', '央求'],
  ['恳求', '懇求'],
  ['祈求', '祈求'],
  ['乞求', '乞求'],
  ['征求', '徵求'],
  ['谋求', '謀求'],
  ['追求', '追求'],
  ['寻求', '尋求'],
  ['需求', '需求'],
  ['需要', '需要'],
  ['力求', '力求'],
  ['强求', '強求'],
  ['哀求', '哀求'],
  ['苛求', '苛求'],
  ['诉求', '訴求'],
  ['企求', '企求'],
  ['希求', '希求'],
  ['渴求', '渴求'],
  ['奢求', '奢求'],
  ['服务器', '伺服器'],
  ['二进位制', '二進位'],
  ['二进制', '二進位'],
  ['扩充套件', '擴充功能'],
  ['安装扩展', '安裝擴充功能'],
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
  ['网卡', '網路卡'],
  ['网络', '網路'],
  ['登录', '登入'],
  ['账号', '帳號'],
  ['账户', '帳戶'],
  ['账单', '帳單'],
  ['刷新', '重新整理'],
  ['重载', '重新載入'],
  ['视频', '影片'],
  ['音频', '音訊'],
  ['发送', '傳送'],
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
  ['批复', '批覆'],
  ['复杂', '複雜'],
  ['复合', '複合'],
  ['复数', '複數'],
  ['复用', '複用'],
  ['复选', '複選'],
  ['复核', '複核'],
  ['复审', '複審'],
  ['复查', '複查'],
  ['复写', '複寫'],
  ['复印', '影印'],
  ['复习', '複習'],
  ['复试', '複試'],
  ['复述', '複述'],
  ['复议', '複議'],
  ['复盘', '複盤'],
  ['复验', '複驗'],
  ['复检', '複檢'],
  ['复本', '複本'],
  ['复件', '複件'],
  ['录制', '錄製'],
  ['制作', '製作'],
  ['定制', '自訂'],
  ['自定义', '自訂'],
  ['准备', '準備'],
  ['标准', '標準'],
  ['为准', '為準'],
  ['准确', '準確'],
  ['精准', '精準'],
  ['基准', '基準'],
  ['准时', '準時'],
  ['准则', '準則'],
  ['水准', '水準'],
  ['占用', '佔用'],
  ['占有', '佔有'],
  ['占比', '佔比'],
  ['占据', '佔據'],
  ['占领', '佔領'],
  ['独占', '獨佔'],
  ['抢占', '搶佔'],
  ['旅游', '旅遊'],
  ['游戏', '遊戲'],
  ['漫游', '漫遊'],
  ['游玩', '遊玩'],
  ['游客', '遊客'],
  ['游览', '遊覽'],
  ['干净', '乾淨'],
  ['干脆', '乾脆'],
  ['干燥', '乾燥'],
  ['饼干', '餅乾'],
  ['干粮', '乾糧'],
  ['干货', '乾貨'],
  ['干果', '乾果'],
  ['干洗', '乾洗'],
  ['烘干', '烘乾'],
  ['晾干', '晾乾'],
  ['擦干', '擦乾'],
  ['风干', '風乾'],
  ['晒干', '曬乾'],
  ['干涸', '乾涸'],
  ['干枯', '乾枯'],
  ['干旱', '乾旱'],
  ['干杯', '乾杯'],
  ['干扰', '干擾'],
  ['干预', '干預'],
  ['干涉', '干涉'],
  ['干系', '干係'],
  ['不相干', '不相干'],
  ['相干', '相干'],
  ['若干', '若干'],
  ['无干', '無干'],
  ['干活', '幹活'],
  ['干劲', '幹勁'],
  ['干部', '幹部'],
  ['干事', '幹事'],
  ['干将', '幹將'],
  ['干练', '幹練'],
  ['干线', '幹線'],
  ['干道', '幹道'],
  ['干流', '幹流'],
  ['干员', '幹員'],
  ['干才', '幹才'],
  ['互相', '互相'],
  ['真相', '真相'],
  ['长相', '長相'],
  ['变相', '變相'],
  ['面相', '面相'],
  ['首相', '首相'],
  ['丞相', '丞相'],
  ['宰相', '宰相'],
  ['照相', '照相'],
  ['假若', '假若'],
  ['倘若', '倘若'],
  ['如若', '如若'],
  ['宛若', '宛若'],
  ['恍若', '恍若'],
  ['仿若', '仿若'],
  ['莫若', '莫若'],
  ['毫无', '毫無'],
  ['并无', '並無'],
  ['绝无', '絕無'],
  ['全无', '全無'],
  ['再无', '再無'],
  ['尚无', '尚無'],
  ['暂无', '暫無'],
  ['已无', '已無'],
  ['别无', '別無'],
  ['虚无', '虛無'],
  ['关系', '關係'],
  ['折叠', '摺疊'],
  ['已通过', '已通過'],
  ['全部通过', '全部通過'],
  ['未通过', '未通過'],
  ['通过的', '通過的'],
  ['通过验证', '通過驗證'],
  ['通过校验', '通過校驗'],
  ['通过审核', '通過審核'],
  ['通过审批', '通過審批'],
  ['通过检查', '通過檢查'],
  ['通过测试', '通過測試'],
  ['通过', '透過'],
  ['镜像', '鏡像'],
  ['全局性', '全域'],
  ['全局', '全域'],
  ['性能', '效能'],
  ['性质', '性質'],
  ['性格', '性格'],
  ['性别', '性別'],
  ['集合', '集合'],
  ['集群', '叢集'],
  ['集中', '集中'],
  ['集成', '整合'],
  ['访问', '存取'],
  ['许可权', '權限'],
  ['权限', '權限'],
  ['这台', '這台'],
  ['一台', '一台'],
  ['平台', '平台'],
  ['前台', '前台'],
  ['后台', '後台'],
  ['只能', '只能'],
  ['审核', '審核'],
  ['添加', '新增'],
  ['运行', '執行'],
  ['加载', '載入'],
  ['连接', '連線'],
  ['保存', '儲存'],
  ['文件', '檔案'],
  ['数据', '資料'],
  ['支持', '支援'],
  ['查看', '檢視'],
  ['实时', '即時'],
  ['用户', '使用者'],
  ['创建', '建立'],
  ['禁用', '停用'],
  ['卸载', '解除安裝'],
  ['导入', '匯入'],
  ['导出', '匯出'],
  ['打印', '列印'],
  ['回调', '回呼'],
  ['进程', '處理程序'],
  ['线程', '執行緒'],
  ['日志', '日誌'],
  ['异步', '非同步'],
  ['变量', '變數'],
  ['当前', '目前'],
  ['脚本', '指令碼'],
  ['视图', '檢視'],
  ['交互', '互動'],
  ['了解', '瞭解'],
  ['合并', '合併'],
  ['并入', '併入'],
  ['并购', '併購'],
  ['归并', '歸併'],
  ['吞并', '吞併'],
  ['兼并', '兼併'],
  ['一并', '一併'],
  ['头发', '頭髮'],
  ['理发', '理髮'],
  ['发型', '髮型'],
  ['毛发', '毛髮'],
  ['白发', '白髮'],
  ['黑发', '黑髮'],
  ['长发', '長髮'],
  ['短发', '短髮'],
  ['发丝', '髮絲'],
  ['字段', '欄位'],
  ['云端', '雲端'],
  ['绑定', '繫結'],
  ['设备', '裝置'],
  ['内置', '內建'],
  ['字体', '字型'],
  ['高级', '高階'],
  ['兼容', '相容'],
  ['批量', '批次'],
  ['远程', '遠端'],
  ['参数', '引數'],
]

// Terms kept verbatim across OpenCC `s2twp` (e.g. API endpoint `接口` must not collapse
// into UI `介面`).
const PROTECTED_TERMS = ['接口']

// Unambiguous Taiwan corner-bracket punctuation normalization applied after OpenCC `s2twp`
// (runtime `toTraditional()` handles these directly in `RUNTIME_CHAR_OVERRIDES`; `’` is
// converted contextually so English intra-word apostrophes like `Bot’s` / `don’t` stay intact).
const POST_PUNCTUATION = [
  ['“', '「'],
  ['”', '」'],
  ['‘', '『'],
]

export const DICT_OVERRIDES = {
  // "撤销" means Revoke (撤銷) for permissions/sessions, but Undo (復原) for edit history.
  Revoke: '撤銷',
  Undo: '復原',
  Undone: '已復原',
  'Undo this change': '復原這條更改',
  'Click again to undo': '再點一次復原',
  // "扩展" means browser/editor extension (noun) here, not the verb "擴充".
  Extensions: '擴充功能',
  // "项目" means Project (專案) in general, but Item(s) (項目) for list/catalog entries.
  Items: '項目',
  'No items': '沒有項目',
  'In catalog: the Bot loads this only when it needs it.': '清單：Bot 僅在需要時載入此項目。',
  'Allow it in Shared capabilities.': '請在共享能力中允許此項目。',
  // "句柄" is a one-time secret reference, not an OS handle (控制代碼).
  'One-time reference: not saved to Settings → Secrets, deleted on first use, and expires in 24 hours.':
    '一次性參考：不會存進「設定 → 金鑰」，首次使用即刪除，24 小時後失效。',
  // Verb "扩展 DSH 的能力" should be "擴充", not noun "擴充功能"/"擴充套件".
  'Choose the agent’s tools and how it works. Use Standard mode for everyday tasks, or Creator mode to add capabilities to DSH.':
    '選擇 Agent 的工具和工作方式。日常任務用「標準模式」，擴充 DSH 的能力用「創造模式」。',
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
// even though OpenCC `s2t` maps them to HK/classical variants (臺/羣/準/遊/佔).
const VALID_TW_CHARS = new Set(['台', '群', '准', '游', '占'])

// Explicit Taiwan MOE standard single-character overrides where isolated OpenCC `s2twp(ch)`
// defaults to surname, HK/classical, or narrow sense forms (鍾/賬/籤) instead of standard UI forms (鐘/帳/簽),
// plus Taiwan corner quotation marks.
const RUNTIME_CHAR_OVERRIDES = {
  钟: '鐘',
  账: '帳',
  签: '簽',
  '“': '「',
  '”': '」',
  '‘': '『',
  '’': '』',
}

// Phrases whose trailing character may begin a stronger following compound at `i + len - 1`
// (e.g. `无干部` -> `无` + `干部`, `求签名` -> `求` + `签名`, `全局性能` -> `全局` + `性能`,
// `粘贴板子` -> `粘贴` + `板子`, `粘贴板块` -> `粘贴` + `板块`, `许可权限` -> `许可` + `权限`,
// `默认预设集成` -> `默认预设` + `集成`), while standalone occurrences (`与我无干`, `需要求签`,
// `全局性设置`, `粘贴板`, `许可权`, `默认预设集`) still match.
const RIGHT_YIELD_PHRASES = ['求签', '无干', '全局性', '粘贴板', '许可权', '默认预设集', '默认 Agent 预设集']

const PRE_PHRASE_MAP = new Map(PRE_PHRASES)
const MAX_PRE_PHRASE_LEN = PRE_PHRASES.reduce((m, [src]) => Math.max(m, src.length), 0)
const RIGHT_YIELD_SET = new Set(RIGHT_YIELD_PHRASES)

const HAN_CHAR_RE = /[\u4e00-\u9fff]/

function isAsciiAlnum(ch) {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isEnglishApostrophe(text, i, singleQuoteDepth) {
  if (i <= 0 || !isAsciiAlnum(text[i - 1])) return false
  const next = i + 1 < text.length ? text[i + 1] : ''
  if (isAsciiAlnum(next)) return true
  return singleQuoteDepth === 0 && (!next || /[\s.,!?;:)\]}]/.test(next))
}

function hasPhraseAt(text, pos, phraseMap, maxLen) {
  const limit = Math.min(maxLen, text.length - pos)
  for (let len = limit; len >= 2; len--) {
    if (phraseMap.has(text.slice(pos, pos + len))) return true
  }
  return false
}

function tokenizePhrases(text, phraseMap, maxLen, rightYield, onMatch, onChar) {
  let i = 0
  while (i < text.length) {
    let matched = false
    const limit = Math.min(maxLen, text.length - i)
    for (let len = limit; len >= 2; len--) {
      const sub = text.slice(i, i + len)
      const hit = phraseMap.get(sub)
      if (hit !== undefined) {
        const tailPos = i + len - 1
        if (rightYield.has(sub) && tailPos < text.length && hasPhraseAt(text, tailPos, phraseMap, maxLen)) {
          continue
        }
        onMatch(hit)
        i += len
        matched = true
        break
      }
    }
    if (!matched) {
      onChar(text[i], i)
      i++
    }
  }
}

/**
 * Converts a Simplified Chinese string to Taiwan Traditional Chinese via OpenCC `s2twp`
 * plus curated DS Bot phrase and punctuation rules.
 */
export function convertZhToTw(text) {
  if (typeof text !== 'string' || !text || !HAN_CHAR_RE.test(text)) return text
  const placeholders = []
  let out = ''
  const emitProtected = (value) => {
    const token = String.fromCharCode(0xe000 + placeholders.length)
    placeholders.push([token, value])
    out += token
  }
  const buildMap = new Map(PRE_PHRASE_MAP)
  let buildMaxLen = MAX_PRE_PHRASE_LEN
  for (const [, dst] of PRE_PHRASES) {
    if (dst.length >= 2 && !buildMap.has(dst)) {
      buildMap.set(dst, dst)
      if (dst.length > buildMaxLen) buildMaxLen = dst.length
    }
  }
  for (const term of PROTECTED_TERMS) {
    buildMap.set(term, term)
    if (term.length > buildMaxLen) buildMaxLen = term.length
  }
  tokenizePhrases(
    text,
    buildMap,
    buildMaxLen,
    RIGHT_YIELD_SET,
    emitProtected,
    (ch) => { out += ch },
  )
  out = s2twp(out)
  for (const [token, value] of placeholders) {
    out = out.replaceAll(token, value)
  }
  for (const [src, dst] of POST_PUNCTUATION) {
    if (out.includes(src)) out = out.replaceAll(src, dst)
  }
  if (out.includes('’')) {
    let fixed = ''
    let singleQuoteDepth = 0
    for (let i = 0; i < out.length; i++) {
      const ch = out[i]
      if (ch === '『') {
        singleQuoteDepth += 1
        fixed += ch
      } else if (ch === '』') {
        if (singleQuoteDepth > 0) singleQuoteDepth -= 1
        fixed += ch
      } else if (ch === '’') {
        if (isEnglishApostrophe(out, i, singleQuoteDepth)) {
          fixed += ch
        } else {
          if (singleQuoteDepth > 0) singleQuoteDepth -= 1
          fixed += '』'
        }
      } else {
        fixed += ch
      }
    }
    out = fixed
  }
  if (out.includes('QR Code')) {
    out = out
      .replace(/([\u4e00-\u9fff])QR Code/g, '$1 QR Code')
      .replace(/QR Code([\u4e00-\u9fff])/g, 'QR Code $1')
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
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (!/[\u4e00-\u9fff]/.test(ch)) continue
    if (ch === '干') {
      const prev = i > 0 ? text[i - 1] : ''
      const next = i + 1 < text.length ? text[i + 1] : ''
      if ('擾預涉係'.includes(next) || '相若無'.includes(prev)) continue
    }
    if (!VALID_TW_CHARS.has(ch) && s2t(ch) !== ch && t2s(ch) === ch) {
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

// Runtime character map derived from OpenCC `s2twp` + Taiwan MOE standard overrides
// across the full CJK Unified Ideographs block (U+4E00..U+9FFF) plus punctuation
// overrides, so runtime `toTraditional()` never leaves out-of-corpus Simplified
// characters unconverted in third-party plugins, host errors, or release notes.
function buildRuntimeCharMap() {
  const hans = []
  const hant = []
  const seen = new Set()
  const addMapping = (ch) => {
    if (seen.has(ch) || VALID_TW_CHARS.has(ch)) return
    seen.add(ch)
    const mapped = Object.hasOwn(RUNTIME_CHAR_OVERRIDES, ch) ? RUNTIME_CHAR_OVERRIDES[ch] : s2twp(ch)
    if (mapped !== ch && mapped.length === 1) {
      hans.push(ch)
      hant.push(mapped)
    }
  }
  for (const ch of Object.keys(RUNTIME_CHAR_OVERRIDES).sort()) addMapping(ch)
  for (let cp = 0x4e00; cp <= 0x9fff; cp++) addMapping(String.fromCodePoint(cp))
  return { hans: hans.join(''), hant: hant.join('') }
}

function buildRuntimePhraseMap() {
  const map = new Map(PRE_PHRASE_MAP)
  let maxLen = MAX_PRE_PHRASE_LEN
  for (const [, dst] of PRE_PHRASES) {
    if (dst.length >= 2 && !map.has(dst)) {
      map.set(dst, dst)
      if (dst.length > maxLen) maxLen = dst.length
    }
  }
  for (const term of PROTECTED_TERMS) {
    map.set(term, term)
    if (term.length > maxLen) maxLen = term.length
  }
  return { map, maxLen }
}

function makeRuntimeConverter(hans, hant) {
  const charMap = new Map()
  for (let i = 0; i < hans.length; i++) charMap.set(hans[i], hant[i])
  const { map: phraseMap, maxLen } = buildRuntimePhraseMap()
  return (text) => {
    if (typeof text !== 'string' || !text || !HAN_CHAR_RE.test(text)) return text
    let res = ''
    let singleQuoteDepth = 0
    tokenizePhrases(
      text,
      phraseMap,
      maxLen,
      RIGHT_YIELD_SET,
      (hit) => { res += hit },
      (ch, idx) => {
        if (ch === '‘' || ch === '『') {
          singleQuoteDepth += 1
          res += charMap.get(ch) ?? ch
        } else if (ch === '』') {
          if (singleQuoteDepth > 0) singleQuoteDepth -= 1
          res += ch
        } else if (ch === '’') {
          if (isEnglishApostrophe(text, idx, singleQuoteDepth)) {
            res += ch
          } else {
            if (singleQuoteDepth > 0) singleQuoteDepth -= 1
            res += charMap.get(ch) ?? ch
          }
        } else {
          res += charMap.get(ch) ?? ch
        }
      },
    )
    if (res.includes('QR Code')) {
      res = res
        .replace(/([\u4e00-\u9fff])QR Code/g, '$1 QR Code')
        .replace(/QR Code([\u4e00-\u9fff])/g, 'QR Code $1')
    }
    return res
  }
}

export function generateZhTwRuntimeModule() {
  const { hans, hant } = buildRuntimeCharMap()
  return [
    '// Generated by `node scripts/build-zh-tw.mjs` using OpenCC (s2twp) + curated overrides.',
    '// Pure runtime Traditional Chinese converter with zero dependency on `./zh.js`.',
    '// Do not edit by hand; update `src/shared/locales/zh.js` or `scripts/build-zh-tw.mjs` and rebuild.',
    '',
    `const RUNTIME_OVERRIDES = ${JSON.stringify(DICT_OVERRIDES)}`,
    `const RUNTIME_PHRASES = ${JSON.stringify(PRE_PHRASES)}`,
    `const RUNTIME_PROTECTED_TERMS = ${JSON.stringify(PROTECTED_TERMS)}`,
    `const RUNTIME_RIGHT_YIELD = new Set(${JSON.stringify(RIGHT_YIELD_PHRASES)})`,
    'const RUNTIME_PHRASE_MAP = new Map(RUNTIME_PHRASES)',
    'for (const [, dst] of RUNTIME_PHRASES) {',
    '  if (dst.length >= 2 && !RUNTIME_PHRASE_MAP.has(dst)) RUNTIME_PHRASE_MAP.set(dst, dst)',
    '}',
    'for (const term of RUNTIME_PROTECTED_TERMS) RUNTIME_PHRASE_MAP.set(term, term)',
    'let RUNTIME_MAX_PHRASE_LEN = 0',
    'for (const key of RUNTIME_PHRASE_MAP.keys()) {',
    '  if (key.length > RUNTIME_MAX_PHRASE_LEN) RUNTIME_MAX_PHRASE_LEN = key.length',
    '}',
    `const RUNTIME_HANS = ${JSON.stringify(hans)}`,
    `const RUNTIME_HANT = ${JSON.stringify(hant)}`,
    'const RUNTIME_CHAR_MAP = new Map()',
    'for (let i = 0; i < RUNTIME_HANS.length; i++) RUNTIME_CHAR_MAP.set(RUNTIME_HANS[i], RUNTIME_HANT[i])',
    '',
    'const HAN_CHAR_RE = /[\\u4e00-\\u9fff]/',
    '',
    'function isAsciiAlnum(ch) {',
    '  if (!ch) return false',
    '  const code = ch.charCodeAt(0)',
    '  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)',
    '}',
    '',
    'function isEnglishApostrophe(text, i, singleQuoteDepth) {',
    '  if (i <= 0 || !isAsciiAlnum(text[i - 1])) return false',
    "  const next = i + 1 < text.length ? text[i + 1] : ''",
    '  if (isAsciiAlnum(next)) return true',
    '  return singleQuoteDepth === 0 && (!next || /[\\s.,!?;:)\\]}]/.test(next))',
    '}',
    '',
    'function hasPhraseAt(text, pos) {',
    '  const limit = Math.min(RUNTIME_MAX_PHRASE_LEN, text.length - pos)',
    '  for (let len = limit; len >= 2; len--) {',
    '    if (RUNTIME_PHRASE_MAP.has(text.slice(pos, pos + len))) return true',
    '  }',
    '  return false',
    '}',
    '',
    'export function toTraditional(text) {',
    "  if (typeof text !== 'string' || !text || !HAN_CHAR_RE.test(text)) return text",
    "  let res = ''",
    '  let i = 0',
    '  let singleQuoteDepth = 0',
    '  while (i < text.length) {',
    '    let matched = false',
    '    const limit = Math.min(RUNTIME_MAX_PHRASE_LEN, text.length - i)',
    '    for (let len = limit; len >= 2; len--) {',
    '      const sub = text.slice(i, i + len)',
    '      const hit = RUNTIME_PHRASE_MAP.get(sub)',
    '      if (hit !== undefined) {',
    '        const tailPos = i + len - 1',
    '        if (RUNTIME_RIGHT_YIELD.has(sub) && tailPos < text.length && hasPhraseAt(text, tailPos)) continue',
    '        res += hit',
    '        i += len',
    '        matched = true',
    '        break',
    '      }',
    '    }',
    '    if (!matched) {',
    '      const ch = text[i]',
    "      if (ch === '‘' || ch === '『') {",
    '        singleQuoteDepth += 1',
    '        res += RUNTIME_CHAR_MAP.get(ch) ?? ch',
    "      } else if (ch === '』') {",
    '        if (singleQuoteDepth > 0) singleQuoteDepth -= 1',
    '        res += ch',
    "      } else if (ch === '’') {",
    '        if (isEnglishApostrophe(text, i, singleQuoteDepth)) {',
    '          res += ch',
    '        } else {',
    '          if (singleQuoteDepth > 0) singleQuoteDepth -= 1',
    '          res += RUNTIME_CHAR_MAP.get(ch) ?? ch',
    '        }',
    '      } else {',
    '        res += RUNTIME_CHAR_MAP.get(ch) ?? ch',
    '      }',
    '      i++',
    '    }',
    '  }',
    "  if (res.includes('QR Code')) {",
    "    res = res.replace(/([\\u4e00-\\u9fff])QR Code/g, '$1 QR Code').replace(/QR Code([\\u4e00-\\u9fff])/g, 'QR Code $1')",
    '  }',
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
  const runtimeToTrad = makeRuntimeConverter(hans, hant)

  // Emit only the compact delta entries where OpenCC `s2twp` (or DICT_OVERRIDES)
  // differs from the runtime converter, keeping `zh-tw.js` and `client.js` compact
  // while remaining 100% bit-for-bit identical to full OpenCC `s2twp` output.
  const deltaDict = {}
  for (const [k, v] of Object.entries(ZH)) {
    const target = dict[k]
    if (runtimeToTrad(v) !== target) deltaDict[k] = target
  }
  const deltaHostErrors = {}
  const seenHostErrorKeys = new Set()
  for (let i = 0; i < HOST_ERRORS.length; i++) {
    const [re, replacement] = HOST_ERRORS[i]
    const key = String(re)
    if (seenHostErrorKeys.has(key)) throw new Error(`Duplicate HOST_ERRORS pattern key: ${key}`)
    seenHostErrorKeys.add(key)
    const target = hostErrors[i][1]
    if (runtimeToTrad(replacement) !== target) deltaHostErrors[key] = target
  }
  const deltaLocalAgentHostErrors = {}
  const seenLocalAgentKeys = new Set()
  for (let i = 0; i < LOCAL_AGENT_HOST_ERRORS.length; i++) {
    const [re, replacement] = LOCAL_AGENT_HOST_ERRORS[i]
    const key = String(re)
    if (seenLocalAgentKeys.has(key)) throw new Error(`Duplicate LOCAL_AGENT_HOST_ERRORS pattern key: ${key}`)
    seenLocalAgentKeys.add(key)
    const target = localAgentHostErrors[i][1]
    if (runtimeToTrad(replacement) !== target) deltaLocalAgentHostErrors[key] = target
  }

  return [
    '// Generated by `node scripts/build-zh-tw.mjs` using OpenCC (s2twp) + curated overrides.',
    '// Do not edit by hand; update `src/shared/locales/zh.js` or `scripts/build-zh-tw.mjs` and rebuild.',
    '',
    "import { HOST_ERRORS, LOCAL_AGENT_HOST_ERRORS, ZH } from './zh.js'",
    "import { convertDict, convertHostErrors, toTraditional } from './zh-tw-runtime.js'",
    '',
    'export { convertDict, convertHostErrors, toTraditional }',
    '',
    '// Compact OpenCC (s2twp) + override deltas relative to `toTraditional(ZH)`.',
    `const DELTA_DICT = ${JSON.stringify(deltaDict, null, 2)}`,
    '',
    `const DELTA_HOST_ERRORS = ${JSON.stringify(deltaHostErrors, null, 2)}`,
    '',
    `const DELTA_LOCAL_AGENT_HOST_ERRORS = ${JSON.stringify(deltaLocalAgentHostErrors, null, 2)}`,
    '',
    'export const ZH_TW = (() => {',
    '  const out = {}',
    '  for (const [k, v] of Object.entries(ZH)) {',
    '    out[k] = Object.hasOwn(DELTA_DICT, k) ? DELTA_DICT[k] : toTraditional(v)',
    '  }',
    '  return out',
    '})()',
    '',
    'export const HOST_ERRORS_TW = HOST_ERRORS.map(([re, replacement]) => {',
    '  const key = String(re)',
    '  return [',
    '    re,',
    '    Object.hasOwn(DELTA_HOST_ERRORS, key) ? DELTA_HOST_ERRORS[key] : toTraditional(replacement),',
    '  ]',
    '})',
    '',
    'export const LOCAL_AGENT_HOST_ERRORS_TW = LOCAL_AGENT_HOST_ERRORS.map(([re, replacement]) => {',
    '  const key = String(re)',
    '  return [',
    '    re,',
    '    Object.hasOwn(DELTA_LOCAL_AGENT_HOST_ERRORS, key) ? DELTA_LOCAL_AGENT_HOST_ERRORS[key] : toTraditional(replacement),',
    '  ]',
    '})',
    '',
  ].join('\n')
}

export function loadMobileZhDict(sourcePath = MOBILE_ZH_SOURCE) {
  const src = readFileSync(sourcePath, 'utf8')
  const match = src.match(/const MOBILE_ZH:\s*Record<string,\s*string>\s*=\s*(\{[\s\S]*?\n\})/)
  if (!match) throw new Error(`Could not locate MOBILE_ZH in ${sourcePath}`)
  const allMobileZh = runInNewContext(`(${match[1]})`, Object.create(null))
  const senseMatch = src.match(/const MOBILE_SENSE\s*=\s*new Set\((\[[\s\S]*?\])\)/)
  const mobileSense = new Set(senseMatch ? runInNewContext(senseMatch[1], Object.create(null)) : [])
  const mobileOnly = {}
  for (const [k, v] of Object.entries(allMobileZh)) {
    if (!Object.hasOwn(ZH, k) || mobileSense.has(k)) mobileOnly[k] = v
  }
  return mobileOnly
}

export function generateMobileZhTwModule(sourcePath = MOBILE_ZH_SOURCE) {
  const mobileZh = loadMobileZhDict(sourcePath)
  const dict = buildZhTwDict(mobileZh)
  const leaks = []
  for (const [k, v] of Object.entries(dict)) {
    const found = findSimplifiedLeaks(v)
    if (found.length > 0) leaks.push(`MOBILE_ZH_TW[${JSON.stringify(k)}]: ${found.join('')} in ${v}`)
  }
  if (leaks.length > 0) {
    throw new Error(`mobile zh-TW generation leaked Simplified characters:\n${leaks.slice(0, 20).join('\n')}`)
  }
  return [
    '// Generated by `node ds-bot/scripts/build-zh-tw.mjs` using OpenCC (s2twp) + curated Taiwan overrides.',
    '// Do not edit by hand; update `MOBILE_ZH` in `mobile/src/ui/i18n.ts` or `ds-bot/scripts/build-zh-tw.mjs` and rebuild.',
    `export const MOBILE_ZH_TW: Record<string, string> = ${JSON.stringify(dict, null, 2)}`,
    '',
  ].join('\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const nextRuntime = generateZhTwRuntimeModule()
  const next = generateZhTwModule()
  const hasMobileSource = existsSync(MOBILE_ZH_SOURCE)
  if (!hasMobileSource && process.argv.includes('--require-mobile')) {
    console.error(`Missing mobile i18n source: ${MOBILE_ZH_SOURCE}`)
    process.exit(1)
  }
  const nextMobile = hasMobileSource ? generateMobileZhTwModule() : null
  if (process.argv.includes('--check')) {
    let currentRuntime = null
    try { currentRuntime = readFileSync(ZH_TW_RUNTIME_OUTPUT, 'utf8').replaceAll('\r\n', '\n') } catch { /* missing counts as stale */ }
    if (currentRuntime !== nextRuntime) {
      console.error('src/shared/locales/zh-tw-runtime.js is stale: run `npm run build` in ds-bot and commit the result')
      process.exit(1)
    }
    let current = null
    try { current = readFileSync(ZH_TW_OUTPUT, 'utf8').replaceAll('\r\n', '\n') } catch { /* missing counts as stale */ }
    if (current !== next) {
      console.error('src/shared/locales/zh-tw.js is stale: run `npm run build` in ds-bot and commit the result')
      process.exit(1)
    }
    if (nextMobile !== null) {
      let currentMobile = null
      try { currentMobile = readFileSync(MOBILE_ZH_TW_OUTPUT, 'utf8').replaceAll('\r\n', '\n') } catch { /* missing counts as stale */ }
      if (currentMobile !== nextMobile) {
        console.error('mobile/src/ui/locales/zh-tw.ts is stale: run `npm run build` in ds-bot and commit the result')
        process.exit(1)
      }
    }
  } else {
    let currentRuntime = null
    try { currentRuntime = readFileSync(ZH_TW_RUNTIME_OUTPUT, 'utf8') } catch { /* missing file will be created */ }
    if (currentRuntime !== nextRuntime) writeFileSync(ZH_TW_RUNTIME_OUTPUT, nextRuntime)
    let current = null
    try { current = readFileSync(ZH_TW_OUTPUT, 'utf8') } catch { /* missing file will be created */ }
    if (current !== next) writeFileSync(ZH_TW_OUTPUT, next)
    if (nextMobile !== null) {
      let currentMobile = null
      try { currentMobile = readFileSync(MOBILE_ZH_TW_OUTPUT, 'utf8') } catch { /* missing file will be created */ }
      if (currentMobile !== nextMobile) writeFileSync(MOBILE_ZH_TW_OUTPUT, nextMobile)
    }
  }
}
