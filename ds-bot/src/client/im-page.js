// Settings → IM. Laid out like Connectors: requests that wait for the owner on top,
// the IM bots already added, then a grid of platforms. A platform opens its own view
// with setup steps and the form; an added IM bot opens a view with its Bot, credentials,
// accounts and chats.
import { createElement as h, Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import qrcode from 'qrcode-generator'
import { IM_PLATFORMS } from '../shared/im-platforms.js'
import { MARKS } from './connector-marks.js'
import { isImeComposing } from './enter-key.js'
import { MaskedInput } from './secret-card.js'
import { MiddleEllipsis, Switch, useStableBusyWidth } from './ui/controls.js'
import { Dialog } from './ui/dialog.js'
import { useScrollFade } from './ui/scroll-fade.js'
import { Segmented, stepMenuFocus, useLinger } from './motion.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { BotAvatar, RoomAvatar } from './mark.js'
import { Caret, useAnchoredMenu } from './model-menu.js'
import { CheckIcon, ChatsIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from './icons.js'
import { hostText, t } from './i18n.js'

// Brand marks where Simple Icons has one; the others get a plain monogram tile.
const BRAND = { telegram: 'telegram', weixin: 'wechat', qq: 'qq', discord: 'discord', slack: 'slack' }
const MONO = { feishu: '飞', dingtalk: '钉', wecom: '企' }

const GUIDES = {
  telegram: {
    link: ['https://t.me/BotFather', 'BotFather'],
    steps: ['In Telegram, open @BotFather and send /newbot.', 'Give the bot a name and a username.', 'Paste the token that BotFather sends.'],
  },
  feishu: {
    link: ['https://open.feishu.cn/app', 'open.feishu.cn'],
    lark: ['https://open.larksuite.com/app', 'open.larksuite.com'],
    steps: [
      'Create a custom app in the developer console and add the bot capability.',
      'Grant the permissions to read and send messages.',
      'Paste the App ID and App Secret from Credentials, then connect.',
      'Under Events & callbacks, receive events through a long connection, add the receive message event, and publish a version.',
    ],
  },
  dingtalk: {
    link: ['https://open-dev.dingtalk.com/', 'open-dev.dingtalk.com'],
    steps: ['Create an app in the developer console and add a robot.', 'Set the robot to receive messages in Stream mode, then publish it.', 'Paste the Client ID and Client Secret.'],
  },
  wecom: {
    link: ['https://work.weixin.qq.com/', 'work.weixin.qq.com'],
    steps: ['In WeCom, create an intelligent robot in API mode with a long connection.', 'Paste the Bot ID and Secret.'],
  },
  qq: {
    link: ['https://q.qq.com/qqbot/', 'q.qq.com'],
    steps: ['Create a bot on the QQ Open Platform.', 'Paste the App ID and App Secret from the development settings.', 'Until the bot is published, add your QQ account to its sandbox.'],
  },
  discord: {
    link: ['https://discord.com/developers/applications', 'Developer Portal'],
    steps: ['Create an application in the Developer Portal and open Bot.', 'Turn on Message Content Intent, then reset and copy the token.', 'Invite the bot to your server with the bot scope.'],
  },
  slack: {
    link: ['https://api.slack.com/apps', 'api.slack.com'],
    steps: [
      'Create an app and turn on Socket Mode.',
      'Make an app-level token with connections:write.',
      'Add the scopes app_mentions:read, chat:write, im:history and files:read, and subscribe to app_mention and message.im.',
      'Install the app to the workspace and paste both tokens.',
    ],
  },
}

const CONFIRM_EXPIRE_MS = 4_000

export const platformOf = id => IM_PLATFORMS.find(entry => entry.id === id) ?? { id, name: id, fields: [] }

export function connTitle(conn, shown = platformOf(conn?.platform)) {
  const raw = typeof conn?.account?.name === 'string' ? conn.account.name.trim() : ''
  if (raw === '' || raw === shown.name) return t(shown.name)
  return raw
}

export function ImMark({ id, size = 36 }) {
  const Brand = MARKS[BRAND[id]]
  return h('span', { className: 'bt-app-icon bt-im-icon', style: { width: size, height: size }, 'data-small': size < 30 || undefined },
    Brand ? h(Brand) : h('span', { className: 'bt-im-mono', style: { background: `var(--bt-im-${id}, var(--bt-ink-2))` }, 'aria-hidden': true }, MONO[id] ?? id.slice(0, 1).toUpperCase()))
}

export function failedSendsOf(status) {
  return Array.isArray(status?.failedSends) ? status.failedSends.filter(item => item && item.count > 0) : []
}

export function stateOf(conn, status) {
  if (!conn?.enabled) return 'off'
  if (status?.offReason === 'secrets-locked' || status?.offReason === 'read-only') return 'off'
  if (status?.offReason === 'missing-secrets') return 'error'
  const connStatus = status?.connection ?? status
  if (connStatus?.state === 'off' && status?.offReason) return 'off'
  if (connStatus?.state === 'ready' || connStatus?.state === 'error' || connStatus?.state === 'retrying' || connStatus?.state === 'connecting') {
    return connStatus.state
  }
  if (conn?.needsCredentials) return 'error'
  return 'connecting'
}

export function stateText(conn, status, { includeFailed = false } = {}) {
  const state = stateOf(conn, status)
  const connStatus = status?.connection ?? status
  if (state === 'off') {
    if (!conn?.enabled) return t('Disabled')
    if (status?.offReason === 'secrets-locked') return t('Secrets locked')
    if (status?.offReason === 'read-only') return t('Active in another window')
    return t('Disabled')
  }
  if (state === 'ready') {
    if (includeFailed && failedSendsOf(status).length > 0) return t('Delivery failed')
    return t('Connected')
  }
  if (state === 'retrying') {
    return connStatus?.error ? t('Retrying: {error}', { error: hostText(connStatus.error) }) : t('Retrying…')
  }
  if (state === 'error') {
    if (status?.offReason === 'missing-secrets') return t('Needs update')
    if (connStatus?.error) return t('Could not connect: {error}', { error: hostText(connStatus.error) })
    if (conn?.needsCredentials) return t('Needs update')
    return t('Could not connect: {error}', { error: '' })
  }
  if (includeFailed && failedSendsOf(status).length > 0) return t('Delivery failed')
  return t('Connecting…')
}

export function chatDisplay(conn, key, chat) {
  if (chat?.kind === 'group') {
    const title = typeof chat.title === 'string' ? chat.title.trim() : ''
    const named = title !== '' && title !== key
    return { name: named ? title : t('Group chat'), id: named ? null : key }
  }
  const title = typeof chat?.title === 'string' ? chat.title.trim() : ''
  const pairedName = (conn?.paired ?? []).find(entry => entry.id === key)?.name ?? ''
  const resolved = title || pairedName
  return { name: resolved || t('Direct message'), id: resolved ? null : key }
}

const chatRank = chat => (chat?.kind === 'group' ? (chat.target ? 1 : 0) : 2)

export function sortChats(chats) {
  return Object.entries(chats ?? {}).sort(([keyA, a], [keyB, b]) => {
    const diff = chatRank(a) - chatRank(b)
    if (diff !== 0) return diff
    return (b?.at ?? 0) - (a?.at ?? 0) || keyA.localeCompare(keyB)
  })
}

const Dot = ({ state }) => h('span', { className: 'bt-im-dot', 'data-state': state, 'aria-hidden': true })

const Tick = ({ on }) => h('span', { className: 'bt-model-tick', 'aria-hidden': true }, on ? h(CheckIcon) : null)

const sameTarget = (a, b) => (a?.botId ?? null) === (b?.botId ?? null) && (a?.roomId ?? null) === (b?.roomId ?? null)

function RoomIcon({ room, roster }) {
  if (Array.isArray(room?.members) && room.members.length > 0) {
    return h('span', { className: 'bt-im-room-ava', 'aria-hidden': true }, h(RoomAvatar, { room, roster, size: 20 }))
  }
  return h('span', { className: 'bt-im-room', 'aria-hidden': true }, h(ChatsIcon))
}

// Who an IM bot or an IM group talks to: a Bot, or with `rooms` also a group chat.
function TargetMenu({ value, roster, rooms = false, label, onPick, disabled = false }) {
  const { isOpen, shownPlace, leaving, button, menu, open, close } = useAnchoredMenu()
  const [query, setQuery] = useState('')
  const search = useRef(null)
  const list = useRef(null)
  const bots = roster.bots ?? []
  const allRooms = roster.rooms ?? []
  const roomRoster = useMemo(
    () => (roster.byId ? roster : { ...roster, byId: Object.fromEntries(bots.map(entry => [entry.id, entry])) }),
    [roster, bots],
  )
  const hasBotRef = value?.botId !== undefined && value.botId !== null && value.botId !== ''
  const hasRoomRef = value?.roomId !== undefined && value.roomId !== null && value.roomId !== ''
  const bot = hasBotRef ? bots.find(entry => entry.id === value.botId) : undefined
  const room = hasRoomRef ? allRooms.find(entry => entry.id === value.roomId) : undefined
  const missing = (hasBotRef && !bot) || (hasRoomRef && !room)
  const groupChats = rooms ? allRooms : []
  const searchable = bots.length + groupChats.length > 1
  // Reopening during the exit can reuse the same input, so focus follows the open state.
  useLayoutEffect(() => {
    if (isOpen && searchable) search.current?.focus({ preventScroll: true })
  }, [isOpen, searchable])
  const needle = query.trim().toLowerCase()
  const matches = entry => entry.name.toLowerCase().includes(needle)
  const visibleBots = needle === '' ? bots : bots.filter(matches)
  const visibleRooms = needle === '' ? groupChats : groupChats.filter(matches)
  const canUnbind = rooms && needle === ''
  useScrollFade(list, { axis: 'y', active: isOpen, syncKey: `${query}:${visibleBots.length}:${visibleRooms.length}` })
  const toggle = () => {
    if (isOpen) { close(); return }
    setQuery('')
    if (list.current) list.current.scrollTop = 0
    open()
  }
  const pick = (next) => {
    close()
    button.current?.focus()
    if (!sameTarget(value, next)) onPick(next)
  }
  const shown = bot ? h(BotAvatar, { bot, size: 20, badge: false, live: false }) : room ? h(RoomIcon, { room, roster: roomRoster }) : null
  const triggerText = bot?.name ?? room?.name ?? (missing ? (hasBotRef ? t('Bot removed') : t('Target removed')) : t('Not bound'))
  return h(Fragment, null,
    h('button', {
      ref: button,
      type: 'button',
      className: 'bt-model-trigger bt-im-target',
      'aria-haspopup': 'menu',
      'aria-expanded': isOpen,
      'aria-label': label,
      'data-missing': missing || undefined,
      disabled,
      onClick: toggle,
    },
    shown,
    h('span', { className: 'bt-model-name' }, triggerText),
    h(Caret)),
    shownPlace ? createPortal(h('div', { ref: menu, className: `bt-menu bt-model-menu bt-im-menu${shownPlace.bottom !== undefined ? ' bt-menu-up' : ''}`, role: 'menu', 'aria-label': label, style: shownPlace, 'data-leaving': leaving || undefined },
      searchable ? h('div', { className: 'bt-model-search', role: 'presentation' }, h('input', {
        ref: search,
        type: 'search', className: 'bt-input bt-model-search-input', 'aria-label': t('Search'),
        placeholder: rooms ? t('Search') : t('Search Bots…'),
        value: query, autoComplete: 'off', spellCheck: false,
        onChange: event => {
          setQuery(event.target.value)
          if (list.current) list.current.scrollTop = 0
        },
        onKeyDown: (event) => {
          if (isImeComposing(event)) return
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') stepMenuFocus(menu.current, event, event.currentTarget)
        },
      })) : null,
      h('div', { ref: list, className: 'bt-model-scroll' },
        canUnbind ? h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': !bot && !room && !missing, onClick: () => pick(null) }, h('span', { className: 'bt-menu-label' }, t('Not bound')), h(Tick, { on: !bot && !room && !missing })) : null,
        rooms && visibleBots.length > 0 ? h('div', { className: 'bt-model-group', role: 'presentation' }, t('Bots')) : null,
        visibleBots.map(entry => h('button', { key: entry.id, type: 'button', role: 'menuitemradio', 'aria-checked': entry.id === bot?.id, onClick: () => pick({ botId: entry.id }) },
          h(BotAvatar, { bot: entry, size: 20, badge: false, live: false }), h('span', { className: 'bt-menu-label' }, entry.name), h(Tick, { on: entry.id === bot?.id }))),
        visibleRooms.length > 0 ? h('div', { className: 'bt-model-group', role: 'presentation' }, t('Group chats')) : null,
        visibleRooms.map(entry => h('button', { key: entry.id, type: 'button', role: 'menuitemradio', 'aria-checked': entry.id === room?.id, onClick: () => pick({ roomId: entry.id }) },
          h(RoomIcon, { room: entry, roster: roomRoster }), h('span', { className: 'bt-menu-label' }, entry.name), h(Tick, { on: entry.id === room?.id }))),
        !canUnbind && visibleBots.length + visibleRooms.length === 0 ? h('div', { className: 'bt-model-none', role: 'status' }, t('No matches')) : null)), document.body) : null)
}

function Row({ label, children, className }) {
  return h('div', { className: className ? `bt-set-row ${className}` : 'bt-set-row' },
    h('span', { className: 'bt-set-copy' }, label),
    h('span', { className: 'bt-set-control bt-im-control' }, children))
}

function Subview({ title, onBack, children }) {
  const ref = useRef(null)
  useEffect(() => {
    const scroller = ref.current?.closest?.('.bt-settings-scroll')
    if (scroller && scroller.scrollTop > 0) scroller.scrollTop = 0
  }, [])
  return h('div', { ref, className: 'bt-app-sub bt-im-sub' },
    h('div', { className: 'bt-app-sub-head' },
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back'), onClick: onBack }, h(ChevronLeftIcon)),
      h('h3', null, title)),
    children)
}

function Guide({ platform, domain }) {
  const guide = GUIDES[platform]
  if (!guide) return null
  const link = platform === 'feishu' && domain === 'lark' ? guide.lark : guide.link
  return h('div', { className: 'bt-im-guide' },
    h('ol', null, guide.steps.map(step => h('li', { key: step }, t(step)))),
    link ? h('a', { className: 'bt-connector-link', href: link[0], target: '_blank', rel: 'noopener noreferrer' }, t('Open {site}', { site: link[1] })) : null)
}

const QUIET = 4
function QrCode({ text }) {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const count = qr.getModuleCount()
  const size = count + QUIET * 2
  let path = ''
  for (let y = 0; y < count; y += 1) {
    for (let x = 0; x < count; x += 1) if (qr.isDark(y, x)) path += `M${x + QUIET} ${y + QUIET}h1v1h-1z`
  }
  return h('svg', { className: 'bt-im-qr', viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': t('Pairing QR code'), shapeRendering: 'crispEdges' },
    h('rect', { className: 'bt-im-qr-paper', width: size, height: size }),
    h('path', { className: 'bt-im-qr-ink', d: path }))
}

// QR-login platforms (WeChat iLink): im-login-start returns the code text, then
// im-login-wait long-polls until the owner scans and confirms or the code expires.
// When `connId` is provided, updates that existing connection in place.
function QrLogin({ actions, platform, botId = '', connId = null, onDone }) {
  const [round, setRound] = useState(0)
  const [login, setLogin] = useState(null)
  const [status, setStatus] = useState('waiting')
  const [error, setError] = useState(null)
  const onDoneRef = useRef(onDone)
  onDoneRef.current = onDone
  const actionsRef = useRef(actions)
  actionsRef.current = actions

  useEffect(() => {
    if (!connId && !botId) return undefined
    let live = true
    let activeLoginId = null
    let finished = false
    setLogin(null); setStatus('waiting'); setError(null)
    void (async () => {
      try {
        const startPayload = connId ? { platform, connId } : { platform, botId }
        const started = await actionsRef.current.imLoginStart(startPayload)
        if (!live) {
          if (started?.loginId) void Promise.resolve(actionsRef.current.imLoginCancel?.({ platform, loginId: started.loginId })).catch(() => {})
          return
        }
        activeLoginId = started.loginId
        setLogin(started)
        for (;;) {
          const waitPayload = connId
            ? { platform, connId, loginId: started.loginId }
            : { platform, botId, loginId: started.loginId }
          const answer = await actionsRef.current.imLoginWait(waitPayload)
          if (!live) return
          if (answer.status === 'done') {
            finished = true
            activeLoginId = null
            onDoneRef.current?.()
            return
          }
          setStatus(answer.status)
          if (answer.status === 'expired') {
            finished = true
            activeLoginId = null
            return
          }
        }
      } catch (failure) {
        if (live) setError(failure?.message ?? String(failure))
      }
    })()
    return () => {
      live = false
      if (!finished && activeLoginId !== null) {
        const id = activeLoginId
        activeLoginId = null
        void Promise.resolve(actionsRef.current.imLoginCancel?.({ platform, loginId: id })).catch(() => {})
      }
    }
  }, [platform, connId, botId, round])

  const expired = status === 'expired' || error !== null
  const caption = error ? hostText(error) : status === 'scanned' ? t('Scanned — confirm on the phone') : status === 'expired' ? t('Code expired') : login ? t('Scan with WeChat') : t('Getting a code…')
  return h('div', { className: 'bt-im-qr-box', 'data-state': error ? 'error' : status },
    h('div', { className: 'bt-im-qr-frame' },
      login && !expired ? h(QrCode, { text: login.qr }) : h('span', { className: 'bt-im-qr-blank', 'aria-hidden': true }),
      status === 'scanned' ? h('span', { className: 'bt-im-qr-done', 'aria-hidden': true }, h(CheckIcon)) : null),
    h('p', { className: 'bt-im-qr-caption', role: error ? 'alert' : 'status' }, caption),
    expired ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setRound(value => value + 1) }, t('Get a new code')) : null)
}

function FieldInputRow({ field, value, onChange, onEnter, disabled, secretPlaceholder = null }) {
  if (field.options) {
    const picked = value ?? field.options[0][0]
    return h(Row, { label: t(field.label) },
      h(Segmented, { label: t(field.label), value: picked },
        field.options.map(([id, optionLabel]) => h('button', {
          key: id,
          type: 'button',
          disabled,
          'aria-pressed': picked === id,
          onClick: () => { if (!disabled) onChange(id) },
        }, t(optionLabel)))))
  }
  const label = t(field.label)
  const placeholder = field.secret
    ? (secretPlaceholder ?? (field.hint ? `${field.hint}…` : label))
    : label
  return h(Row, { label, className: 'bt-im-field' },
    field.secret
      ? h('label', { className: 'bt-q-field bt-secret-field bt-im-secret' },
          h(MaskedInput, { value: value ?? '', onChange, onEnter, label, placeholder, disabled }))
      : h('input', {
          className: 'bt-input',
          disabled,
          'aria-label': label,
          placeholder,
          spellCheck: false,
          autoComplete: 'off',
          value: value ?? '',
          onChange: event => onChange(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && !isImeComposing(event)) onEnter?.()
          },
        }))
}

function AddView({ platform, roster, actions, onBack }) {
  const shown = platformOf(platform)
  const [fields, setFields] = useState({})
  const [botId, setBotId] = useState(roster.bots?.[0]?.id ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEscape(onBack, true, { priority: ESCAPE_PRIORITY.DIALOG + 1 })
  const connectStable = useStableBusyWidth(busy)
  const bots = roster.bots ?? []
  const activeBotId = bots.some(entry => entry.id === botId) ? botId : (bots[0]?.id ?? '')
  const set = (key, value) => setFields(current => ({ ...current, [key]: value }))
  const missing = shown.fields.some(field => !field.options && String(fields[field.key] ?? '').trim() === '')
  const add = () => {
    if (busy || activeBotId === '' || missing) return
    connectStable.capture()
    setBusy(true); setError(null)
    void Promise.resolve(actions.imAdd({ platform, botId: activeBotId, fields }))
      .then(() => { if (mounted.current) onBack() })
      .catch(failure => { if (mounted.current) setError(failure?.message ?? String(failure)) })
      .finally(() => { if (mounted.current) setBusy(false) })
  }
  const hasGuide = GUIDES[platform] !== undefined
  return h(Subview, { title: t(shown.name), onBack },
    hasGuide ? h('div', { className: 'bt-im-hero' }, h(ImMark, { id: platform, size: 44 }), h(Guide, { platform, domain: fields.domain })) : null,
    h('div', { className: 'bt-set-card bt-im-form' },
      h(Row, { label: t('Talks to') }, h(TargetMenu, { value: activeBotId ? { botId: activeBotId } : null, roster, label: t('Talks to'), disabled: busy, onPick: next => next?.botId && setBotId(next.botId) })),
      shown.login === 'qr' ? null : shown.fields.map(field => h(FieldInputRow, {
        key: field.key,
        field,
        value: fields[field.key],
        disabled: busy,
        onChange: value => set(field.key, value),
        onEnter: add,
      })),
      shown.login === 'qr'
        ? h('div', { className: 'bt-im-qr-row' },
            bots.length === 0
              ? h('div', { className: 'bt-im-qr-empty' },
                  h('p', { className: 'bt-im-qr-caption' }, t('Create a Bot first')),
                  typeof actions.openSettings === 'function'
                    ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: () => actions.openSettings('bots', 'new') }, t('New Bot'))
                    : null)
              : h(QrLogin, { actions, platform, botId: activeBotId, onDone: () => { if (mounted.current) onBack() } }))
        : null,
      shown.login === 'qr' ? null : h('div', { className: 'bt-im-foot' },
        error ? h('span', { className: 'bt-im-error', role: 'alert' }, hostText(error)) : h('span'),
        h('button', {
          ref: connectStable.ref,
          style: connectStable.style,
          type: 'button',
          className: 'bt-send bt-soft-sm',
          disabled: busy || activeBotId === '' || missing,
          onClick: add,
        }, busy ? t('Connecting…') : t('Connect')))))
}

function Initial({ name }) {
  return h('span', { className: 'bt-im-initial', 'aria-hidden': true }, String(name || '?').replace(/^@/, '').slice(0, 1).toUpperCase())
}

function Requests({ conn, run, busy, actions, withSource = false, readOnly = false }) {
  return conn.requests.map(request => h('div', { key: `${conn.id}:${request.id}`, className: 'bt-set-row bt-im-request' },
    h(Initial, { name: request.name }),
    h('span', { className: 'bt-set-copy' },
      h('span', { className: 'bt-im-name' }, request.name),
      withSource ? h('span', { className: 'bt-set-hint' }, t('Wants to talk through {bot}', { bot: connTitle(conn) })) : null),
    h('span', { className: 'bt-set-control' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly, onClick: () => { if (!readOnly) void run(actions.imPair(conn.id, request.id, false)) } }, t('Deny')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || readOnly, onClick: () => { if (!readOnly) void run(actions.imPair(conn.id, request.id, true)) } }, t('Allow')))))
}

function useRun() {
  const [inflight, setInflight] = useState(0)
  const [error, setError] = useState(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const run = (task, onSuccess, onError) => {
    setInflight(count => count + 1)
    setError(null)
    return Promise.resolve(task)
      .then((value) => {
        if (mounted.current) onSuccess?.(value)
        return true
      })
      .catch((failure) => {
        if (mounted.current) {
          if (onError) onError(failure)
          else setError(failure?.message ?? String(failure))
        }
        return false
      })
      .finally(() => {
        if (mounted.current) setInflight(count => Math.max(0, count - 1))
      })
  }
  return { busy: inflight > 0, error, run }
}

function initialDraft(shown, conn) {
  const next = {}
  for (const field of shown.fields) {
    if (field.options) next[field.key] = conn.settings?.[field.key] ?? field.options[0][0]
    else if (!field.secret) next[field.key] = conn.settings?.[field.key] ?? ''
    else next[field.key] = ''
  }
  return next
}

function CredentialsSection({ conn, shown, actions, disabled, open, onToggle }) {
  const [draft, setDraft] = useState(() => initialDraft(shown, conn))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const settingsKey = JSON.stringify(conn.settings ?? {})
  useEffect(() => {
    setDraft(initialDraft(shown, conn))
    setError(null)
  }, [conn.id, settingsKey, open])

  const saveStable = useStableBusyWidth(saving)
  const set = (key, value) => {
    setDraft(current => ({ ...current, [key]: value }))
    if (error) setError(null)
  }
  const needsAll = Boolean(conn.needsCredentials)
  const missingNonSecret = shown.fields.some(field => !field.options && !field.secret && String(draft[field.key] ?? '').trim() === '')
  const missingRequiredSecret = needsAll && shown.fields.some(field => field.secret && String(draft[field.key] ?? '').trim() === '')
  const changed = shown.fields.some((field) => {
    if (field.secret) return String(draft[field.key] ?? '').trim() !== ''
    if (field.options) return (draft[field.key] ?? field.options[0][0]) !== (conn.settings?.[field.key] ?? field.options[0][0])
    return String(draft[field.key] ?? '').trim() !== String(conn.settings?.[field.key] ?? '').trim()
  })
  const canSave = !disabled && !saving && !missingNonSecret && !missingRequiredSecret && (needsAll || changed)

  const save = () => {
    if (!canSave) return
    const payload = {}
    for (const field of shown.fields) {
      if (field.secret) {
        const trimmed = String(draft[field.key] ?? '').trim()
        if (trimmed !== '') payload[field.key] = trimmed
      } else {
        payload[field.key] = draft[field.key]
      }
    }
    saveStable.capture()
    setSaving(true)
    setError(null)
    void Promise.resolve(actions.imUpdate(conn.id, { fields: payload }))
      .then(() => {
        if (!mounted.current) return
        setDraft(initialDraft(shown, conn))
        onToggle(false)
      })
      .catch((failure) => {
        if (mounted.current) setError(failure?.message ?? String(failure))
      })
      .finally(() => {
        if (mounted.current) setSaving(false)
      })
  }

  const summaryField = shown.fields.find(field => !field.secret && !field.options && conn.settings?.[field.key])
  const summaryValue = summaryField ? String(conn.settings[summaryField.key]) : ''

  return h(Fragment, null,
    h('button', {
      type: 'button',
      className: 'bt-set-row bt-set-collapse bt-im-cred-toggle',
      'aria-expanded': open,
      onClick: () => onToggle(!open),
    },
    h('span', { className: 'bt-set-copy' },
      h('span', { className: 'bt-im-cred-head' },
        h('span', null, t('Credentials')),
        needsAll ? h('span', { className: 'bt-tag', 'data-tone': 'warn' }, t('Needs update')) : null),
      !open && summaryValue ? h('span', { className: 'bt-set-hint bt-im-cred-summary' }, h(MiddleEllipsis, { text: summaryValue, kind: 'id' })) : null),
    h('span', { className: 'bt-chevron bt-collapse-chevron', 'data-open': open || undefined }, h(ChevronDownIcon))),
    open ? h('div', { className: 'bt-im-cred-form bt-im-form' },
      shown.fields.map(field => h(FieldInputRow, {
        key: field.key,
        field,
        value: draft[field.key],
        disabled: disabled || saving,
        secretPlaceholder: needsAll ? (field.hint ? `${field.hint}…` : t(field.label)) : t('Unchanged'),
        onChange: value => set(field.key, value),
        onEnter: save,
      })),
      h('div', { className: 'bt-im-foot' },
        error ? h('span', { className: 'bt-im-error', role: 'alert' }, hostText(error)) : h('span'),
        h('span', { className: 'bt-im-foot-actions' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: () => onToggle(false) }, t('Cancel')),
          h('button', {
            ref: saveStable.ref,
            style: saveStable.style,
            type: 'button',
            className: 'bt-send bt-soft-sm',
            disabled: !canSave,
            onClick: save,
          }, saving ? t('Saving…') : t('Save'))))) : null)
}

function DetailView({ conn, status, roster, actions, onBack }) {
  const readOnly = Boolean(roster?.readOnly)
  const shown = platformOf(conn.platform)
  const { busy, error, run } = useRun()
  const [confirm, setConfirm] = useState(null)
  const [credsOpen, setCredsOpen] = useState(() => Boolean(conn.needsCredentials))
  const [reauth, setReauth] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [removeError, setRemoveError] = useState(null)
  const [removeShown, removeLeaving] = useLinger(removeOpen, 160)
  const cancelRemoveRef = useRef(null)
  const state = stateOf(conn, status)
  const failed = failedSendsOf(status)
  const isQr = shown.login === 'qr'
  const headerReauth = isQr && (state === 'error' || conn.needsCredentials)

  useEffect(() => {
    setCredsOpen(Boolean(conn.needsCredentials))
    setReauth(false)
    setConfirm(null)
    setRemoveOpen(false)
    setRemoveError(null)
  }, [conn.id])
  useEffect(() => {
    if (conn.needsCredentials && !isQr) setCredsOpen(true)
  }, [conn.needsCredentials, isQr])
  useEffect(() => {
    if (confirm === null) return undefined
    const timer = setTimeout(() => setConfirm(null), CONFIRM_EXPIRE_MS)
    return () => clearTimeout(timer)
  }, [confirm])

  useEscape(() => setConfirm(null), !removeOpen && confirm !== null, { priority: ESCAPE_PRIORITY.INLINE_ACTION })
  useEscape(() => setReauth(false), !removeOpen && reauth, { priority: ESCAPE_PRIORITY.DIALOG + 2 })
  useEscape(onBack, !removeOpen, { priority: ESCAPE_PRIORITY.DIALOG + 1 })

  const ask = (key, task) => {
    if (readOnly) return
    if (confirm !== key) { setConfirm(key); return }
    setConfirm(null)
    void run(task())
  }
  const chats = sortChats(conn.chats)
  const title = connTitle(conn, shown)
  const closeRemove = () => { if (!busy) { setRemoveOpen(false); setRemoveError(null) } }
  const confirmRemove = () => {
    if (readOnly || busy) return
    setRemoveError(null)
    void run(actions.imRemove(conn.id), () => {
      setRemoveOpen(false)
      onBack()
    }, (failure) => {
      setRemoveError(failure?.message ?? String(failure))
    })
  }

  return h(Subview, { title, onBack },
    error ? h('div', { className: 'bt-im-banner', role: 'alert' }, hostText(error)) : null,
    conn.needsCredentials ? h('div', { className: 'bt-im-banner bt-im-banner-warn', role: 'alert' }, isQr ? t('Scan the QR code again to reconnect.') : t('Re-enter all credentials to reconnect.')) : null,
    h('div', { className: 'bt-set-card' },
      h('div', { className: 'bt-set-row bt-im-head', 'data-state': state },
        h(ImMark, { id: conn.platform, size: 40 }),
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-im-title' }, title),
          h('span', { className: 'bt-im-status' }, h(Dot, { state }), h('span', { className: 'bt-im-status-text' }, `${t(shown.name)} · ${stateText(conn, status)}`))),
        h('span', { className: 'bt-set-control' },
          !conn.needsCredentials && (state === 'error' || state === 'retrying')
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly, onClick: () => run(actions.imRetry(conn.id)) }, t('Try again'))
            : null,
          headerReauth
            ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || readOnly, onClick: () => setReauth(open => !open) }, reauth ? t('Cancel') : t('Scan QR again'))
            : null,
          h(Switch, { on: conn.enabled, label: t('Enabled'), disabled: busy || readOnly, onChange: on => run(actions.imUpdate(conn.id, { enabled: on })) }))),
      h(Row, { label: t('Talks to') }, h(TargetMenu, { value: conn.botId ? { botId: conn.botId } : null, roster, label: t('Talks to'), disabled: busy || readOnly, onPick: next => next?.botId && run(actions.imUpdate(conn.id, { botId: next.botId })) })),
      isQr
        ? h(Fragment, null,
            !headerReauth
              ? h(Row, { label: t('QR login') },
                  h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly, onClick: () => setReauth(open => !open) }, reauth ? t('Cancel') : t('Scan QR again')))
              : null,
            reauth && !readOnly
              ? h('div', { className: 'bt-im-qr-row' }, h(QrLogin, { actions, platform: conn.platform, connId: conn.id, onDone: () => setReauth(false) }))
              : null)
        : (shown.fields.length > 0
            ? h(CredentialsSection, { conn, shown, actions, disabled: busy || readOnly, open: credsOpen, onToggle: setCredsOpen })
            : null)),
    failed.length > 0 ? h('section', { className: 'bt-set-section' },
      h('h3', null, t('Failed deliveries')),
      h('div', { className: 'bt-set-card bt-im-failed-card' },
        failed.map((item) => {
          const info = chatDisplay(conn, item.chatKey, conn.chats?.[item.chatKey])
          return h('div', { key: item.chatKey, className: 'bt-set-row bt-im-failed-row' },
            h('span', { className: 'bt-set-copy' },
              h('span', { className: 'bt-im-failed-head' },
                h('span', { className: 'bt-im-name' }, info.name),
                info.id ? h('code', { className: 'bt-im-chat-id' }, h(MiddleEllipsis, { text: info.id, kind: 'id' })) : null,
                h('span', { className: 'bt-tag', 'data-tone': 'error' }, item.count === 1 ? t('1 message') : t('{count} messages', { count: item.count }))),
              item.error ? h('span', { className: 'bt-im-failed-reason' }, hostText(item.error)) : null),
            h('span', { className: 'bt-set-control' },
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || readOnly || !conn.enabled, onClick: () => run(actions.imRetry(conn.id, item.chatKey)) }, t('Retry')),
              h('button', { type: 'button', className: 'bt-mini bt-im-danger', disabled: busy || readOnly, onClick: () => run(actions.imClearFailed(conn.id, item.chatKey)) }, t('Dismiss'))))
        }))) : null,
    conn.requests.length > 0 ? h('section', { className: 'bt-set-section' },
      h('h3', null, t('Waiting for approval')),
      h('div', { className: 'bt-set-card bt-im-attn' }, h(Requests, { conn, run, busy, actions, readOnly }))) : null,
    h('section', { className: 'bt-set-section' },
      h('h3', null, t('Accounts')),
      h('div', { className: 'bt-set-card' },
        conn.paired.length === 0
          ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Send the IM bot a message to connect your account')))
          : conn.paired.map(entry => h('div', { key: entry.id, className: 'bt-set-row bt-im-account' },
            h(Initial, { name: entry.name }),
            h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-im-name' }, entry.name)),
            h('button', { type: 'button', className: 'bt-mini bt-im-danger', 'data-confirm': confirm === `p:${entry.id}` || undefined, disabled: busy || readOnly, onClick: () => ask(`p:${entry.id}`, () => actions.imUnpair(conn.id, entry.id)) }, confirm === `p:${entry.id}` ? t('Remove?') : t('Remove')))))),
    chats.length > 0 ? h('section', { className: 'bt-set-section' },
      h('h3', null, t('Chats')),
      h('div', { className: 'bt-set-card' },
        chats.map(([key, chat]) => {
          const info = chatDisplay(conn, key, chat)
          return h('div', { key, className: 'bt-set-row bt-im-chat' },
            h('span', { className: 'bt-set-copy bt-im-chat-copy' },
              h('span', { className: 'bt-im-chat-head' },
                h('span', { className: 'bt-im-name' }, info.name),
                h('span', { className: 'bt-tag' }, chat.kind === 'group' ? t('Group') : t('Direct'))),
              info.id ? h('code', { className: 'bt-im-chat-id' }, h(MiddleEllipsis, { text: info.id, kind: 'id' })) : null),
            h('span', { className: 'bt-set-control' },
              chat.kind === 'group'
                ? h(TargetMenu, { value: chat.target ?? null, roster, rooms: true, label: t('Bound to'), disabled: busy || readOnly, onPick: target => run(actions.imChat(conn.id, { chatKey: key, target })) })
                : null,
              h('button', { type: 'button', className: 'bt-mini bt-im-danger', 'data-confirm': confirm === `c:${key}` || undefined, disabled: busy || readOnly, onClick: () => ask(`c:${key}`, () => actions.imChat(conn.id, { chatKey: key, remove: true })) }, confirm === `c:${key}` ? t('Remove?') : t('Remove'))))
        }))) : null,
    h('div', { className: 'bt-set-card' },
      h('button', { type: 'button', className: 'bt-set-row bt-im-remove', disabled: busy || readOnly, onClick: () => { if (!readOnly) { setRemoveError(null); setRemoveOpen(true) } } },
        t('Remove IM bot'))),
    removeShown ? h(Dialog, {
      open: removeOpen,
      leaving: removeLeaving,
      variant: 'confirm',
      portal: true,
      title: t('Remove IM bot'),
      initialFocusRef: cancelRemoveRef,
      busy,
      onClose: closeRemove,
      footer: h(Fragment, null,
        h('button', { ref: cancelRemoveRef, type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: closeRemove }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-send bt-soft-sm bt-im-danger-btn', disabled: busy || readOnly, onClick: confirmRemove }, t('Remove'))),
    },
    h('p', { className: 'bt-im-dialog-body' }, t('Remove this IM bot? Its accounts and chats are removed too.')),
    removeError ? h('div', { className: 'bt-im-banner', role: 'alert' }, hostText(removeError)) : null) : null)
}

function BotRow({ conn, status, roster, onOpen }) {
  const shown = platformOf(conn.platform)
  const state = stateOf(conn, status)
  const failed = failedSendsOf(status)
  const hasDeliveryFailed = (state === 'ready' || state === 'connecting') && failed.length > 0
  const bot = (roster.bots ?? []).find(entry => entry.id === conn.botId)
  const botMissing = Boolean(conn.botId) && !bot
  const waiting = conn.requests.length
  const statusLine = [
    t(shown.name),
    stateText(conn, status, { includeFailed: true }),
    bot ? t('Talks to {bot}', { bot: bot.name }) : null,
  ].filter(Boolean).join(' · ')
  return h('button', {
    type: 'button',
    className: 'bt-set-row bt-im-bot',
    'data-state': state,
    'data-delivery-failed': hasDeliveryFailed || undefined,
    'data-missing': botMissing || undefined,
    onClick: onOpen,
  },
  h(ImMark, { id: conn.platform, size: 36 }),
  h('span', { className: 'bt-set-copy' },
    h('span', { className: 'bt-im-title-row' },
      h('span', { className: 'bt-im-title' }, connTitle(conn, shown)),
      botMissing ? h('span', { className: 'bt-tag', 'data-tone': 'warn', 'data-missing': '' }, t('Bot removed')) : null),
    h('span', { className: 'bt-im-status' },
      h(Dot, { state: hasDeliveryFailed ? 'warn' : state }),
      h('span', { className: 'bt-im-status-text' }, statusLine))),
  waiting > 0 ? h('span', { className: 'bt-im-count', 'aria-label': t('{count} waiting for approval', { count: waiting }) }, waiting) : null,
  h('span', { className: 'bt-chevron' }, h(ChevronRightIcon)))
}

function PlatformTile({ platform, count, tileState, onOpen, disabled = false, hint = null }) {
  return h('button', {
    type: 'button',
    className: 'bt-app bt-im-tile',
    'data-state': tileState,
    disabled,
    onClick: onOpen,
  },
  h('span', { className: 'bt-app-main bt-im-tile-main' },
    h(ImMark, { id: platform.id }),
    h('span', { className: 'bt-app-text' },
      h('span', { className: 'bt-app-name' }, t(platform.name)),
      count > 0 ? h('span', { className: 'bt-app-status' }, t('{count} added', { count })) : hint ? h('span', { className: 'bt-app-status' }, hint) : null)),
  h('span', { className: 'bt-app-btn', 'aria-hidden': true }, count > 0 ? t('Add') : t('Connect')))
}

// `only`: one platform by itself, for the Settings input.
export function ImPage({ roster, actions, only = null }) {
  const readOnly = Boolean(roster?.readOnly)
  const [view, setView] = useState(null)
  const { busy, error, run } = useRun()
  const wanted = id => only === null || id === only
  const list = (roster.im?.connections ?? []).filter(conn => wanted(conn.platform))
  const statuses = roster.imStatus ?? {}
  const platforms = (roster.im?.platforms ?? []).filter(wanted).map(platformOf)
  const back = () => setView(null)

  if (view?.add && !readOnly) return h(AddView, { key: view.add, platform: view.add, roster, actions, onBack: back })
  const open = view?.conn ? list.find(conn => conn.id === view.conn) : undefined
  if (open) return h(DetailView, { conn: open, status: statuses[open.id], roster, actions, onBack: back })

  const waiting = list.filter(conn => conn.requests.length > 0)
  return h('div', { className: 'bt-apps bt-im-page' },
    error ? h('div', { className: 'bt-im-banner', role: 'alert' }, hostText(error)) : null,
    waiting.length > 0 ? h('section', { className: 'bt-set-section' },
      h('h3', null, t('Waiting for approval')),
      h('div', { className: 'bt-set-card bt-im-attn' }, waiting.map(conn => h(Requests, { key: conn.id, conn, run, busy, actions, readOnly, withSource: true })))) : null,
    list.length > 0 ? h('section', { className: 'bt-set-section' },
      only !== null ? null : h('h3', null, t('Your IM bots')),
      h('div', { className: 'bt-set-card' }, list.map(conn => h(BotRow, { key: conn.id, conn, status: statuses[conn.id], roster, onOpen: () => setView({ conn: conn.id }) })))) : null,
    h('section', { className: 'bt-app-section', 'data-tour': 'im-platforms' },
      only !== null ? null : h('div', { className: 'bt-app-section-head' }, h('h3', null, list.length > 0 ? t('Add an IM bot') : t('Choose a platform'))),
      h('div', { className: 'bt-app-grid' }, platforms.map((platform) => {
        const own = list.filter(conn => conn.platform === platform.id)
        const hasReady = own.some(conn => stateOf(conn, statuses[conn.id]) === 'ready')
        const hasError = own.some(conn => conn.enabled && stateOf(conn, statuses[conn.id]) === 'error')
        const tileState = hasReady ? 'ready' : hasError ? 'error' : 'off'
        return h(PlatformTile, {
          key: platform.id,
          platform,
          count: own.length,
          tileState,
          disabled: readOnly,
          hint: only !== null ? t('IM') : null,
          onOpen: () => { if (!readOnly) setView({ add: platform.id }) },
        })
      }))))
}

export const IM_CSS = `
.bt-im-page{gap:20px}
.bt-im-page .bt-app-section{margin-top:0;gap:6px}
.bt-im-icon{overflow:hidden}
.bt-im-icon svg{width:22px;height:22px}
.bt-im-icon[data-small] svg{width:16px;height:16px}
.bt-im-mono{display:inline-flex;align-items:center;justify-content:center;width:62%;height:62%;border-radius:6px;color:var(--bt-im-mark-ink);font-size:13px;line-height:1;font-weight:600;transition:filter .6s ease,opacity .6s ease}
.bt-im-icon[data-small] .bt-im-mono{font-size:10px;border-radius:4px}
.bt-app:not([data-state=ready]) .bt-im-mono{filter:grayscale(1);opacity:.5}
.bt-im-tile{width:100%;font:inherit;color:inherit;text-align:left;cursor:pointer}
.bt-im-tile:disabled{opacity:.6;cursor:default}
.bt-im-tile:hover:not(:disabled) .bt-app-btn{background:var(--bt-active)}
.bt-im-tile:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-im-tile-main{cursor:inherit}
.bt-im-title-row{display:flex;align-items:center;gap:6px;min-width:0}
.bt-im-title{font-size:14px;line-height:20px;font-weight:500;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.bt-im-name{font-size:13px;line-height:18px;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.bt-im-status{display:flex;align-items:flex-start;gap:6px;min-width:0;font-size:12px;line-height:16px;color:var(--bt-ink-3)}
.bt-im-status-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[data-state=error]>.bt-set-copy>.bt-im-status{color:var(--bt-danger)}
[data-state=error]>.bt-set-copy>.bt-im-status .bt-im-status-text,[data-state=retrying]>.bt-set-copy>.bt-im-status .bt-im-status-text{white-space:normal;overflow-wrap:anywhere}
[data-delivery-failed]>.bt-set-copy>.bt-im-status{color:var(--bt-warn)}
.bt-im-dot{flex:none;width:7px;height:7px;margin-top:4.5px;border-radius:50%;corner-shape:round;background:var(--bt-ink-3)}
.bt-im-dot[data-state=ready]{background:var(--bt-green)}
.bt-im-dot[data-state=error]{background:var(--bt-danger)}
.bt-im-dot[data-state=retrying]{background:var(--bt-star)}
.bt-im-dot[data-state=warn]{background:var(--bt-warn)}
.bt-im-dot[data-state=off]{background:none;box-shadow:inset 0 0 0 1.5px var(--bt-ink-3)}
.bt-im-dot[data-state=connecting]{animation:bt-im-breathe 1.4s ease-in-out infinite}
@keyframes bt-im-breathe{50%{opacity:.35}}
.bt-im-bot{gap:12px;padding:12px 16px}
.bt-im-bot .bt-chevron svg{width:14px;height:14px}
.bt-im-count{flex:none;min-width:20px;height:20px;padding:0 6px;box-sizing:border-box;border-radius:999px;background:var(--bt-accent);color:var(--bt-accent-ink);font-size:11px;line-height:20px;font-weight:600;text-align:center;font-variant-numeric:tabular-nums}
.bt-im-attn,.bt-intent .bt-set-card.bt-im-attn{border:.5px solid color-mix(in srgb,var(--bt-accent) 35%,var(--bt-line));border-radius:12px;background:color-mix(in srgb,var(--bt-accent) 5%,var(--bt-card));margin-inline:0;overflow:clip}
.bt-im-failed-card,.bt-intent .bt-set-card.bt-im-failed-card{border:.5px solid color-mix(in srgb,var(--bt-danger) 30%,var(--bt-line));border-radius:12px;background:color-mix(in srgb,var(--bt-danger) 4%,var(--bt-card));margin-inline:0;overflow:clip}
.bt-im-failed-row{gap:12px}
.bt-im-failed-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.bt-im-failed-reason{font-size:12px;line-height:16px;color:var(--bt-danger);overflow-wrap:anywhere}
.bt-im-request,.bt-im-account{gap:12px}
.bt-im-initial{flex:none;width:28px;height:28px;border-radius:50%;corner-shape:round;display:inline-flex;align-items:center;justify-content:center;background:var(--bt-hover);color:var(--bt-ink-2);font-size:12px;font-weight:600}
.bt-im-sub{gap:16px}
.bt-im-hero{display:flex;align-items:flex-start;gap:14px;padding:0}
.bt-im-hero .bt-app-icon{flex:none}
.bt-im-guide{flex:1;min-width:0;display:flex;flex-direction:column;gap:8px;font-size:13px;line-height:20px;color:var(--bt-ink-2)}
.bt-im-guide ol{margin:0;padding:0;list-style:none;counter-reset:bt-im-step;display:flex;flex-direction:column;gap:6px}
.bt-im-guide li{counter-increment:bt-im-step;display:flex;gap:10px}
.bt-im-guide li::before{content:counter(bt-im-step);flex:none;width:20px;height:20px;margin-top:0;border-radius:50%;corner-shape:round;background:var(--bt-hover);color:var(--bt-ink-2);font-size:11px;line-height:20px;font-weight:600;text-align:center;font-variant-numeric:tabular-nums}
.bt-im-guide .bt-connector-link{align-self:flex-start;margin-left:30px}
.bt-im-form .bt-set-row{min-height:56px}
.bt-im-control{flex:0 1 60%;min-width:0;justify-content:flex-end}
.bt-im-field .bt-im-control>.bt-input,.bt-im-field .bt-im-control>.bt-im-secret{flex:1;min-width:0;max-width:360px}
.bt-im-secret{margin:0;height:36px;min-height:36px;padding:0 11px;border:.5px solid var(--bt-line-2);border-radius:8px;background:var(--bt-card);box-sizing:border-box;transition:border-color .14s ease,box-shadow .14s ease,background-color .14s ease}
.bt-im-secret:hover:not(:has(:disabled)):not(:focus-within){border-color:color-mix(in srgb,var(--bt-ink) 24%,transparent)}
.bt-im-secret:focus-within{border-color:var(--bt-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--bt-accent) 22%,transparent)}
.bt-im-secret .bt-secret-input{font-size:13px;line-height:18px}
.bt-im-cred-head{display:inline-flex;align-items:center;gap:6px}
.bt-im-cred-summary{font-family:var(--bt-mono);font-size:11px;max-width:260px}
.bt-im-cred-form{display:flex;flex-direction:column;border-radius:10px;background:color-mix(in srgb,var(--bt-hover) 35%,transparent)}
.bt-im-cred-form>.bt-set-row+.bt-set-row,.bt-im-cred-form>.bt-im-foot{border-top:.5px solid var(--bt-line)}
.bt-im-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px}
.bt-im-foot-actions{flex:none;display:inline-flex;align-items:center;gap:8px}
.bt-im-target{max-width:240px}
.bt-im-target .bt-model-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-im-target[data-missing]{color:var(--bt-warn);border-color:color-mix(in srgb,var(--bt-warn) 45%,var(--bt-line-2));background:color-mix(in srgb,var(--bt-warn) 8%,var(--bt-card))}
.bt-im-room{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;corner-shape:round;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-im-room svg{width:12px;height:12px}
.bt-im-room-ava{flex:none;display:inline-flex;align-items:center}
.bt-im-menu button{gap:8px}
.bt-im-error{flex:1;min-width:0;font-size:12px;line-height:16px;color:var(--bt-danger);overflow-wrap:anywhere}
.bt-im-banner{padding:10px 12px;border-radius:12px;background:var(--bt-danger-soft);color:var(--bt-danger);font-size:12px;line-height:16px}
.bt-im-dialog-body+.bt-im-banner{margin-top:10px}
.bt-im-banner-warn{background:color-mix(in srgb,var(--bt-warn) 14%,transparent);color:var(--bt-warn)}
.bt-im-qr-row{display:flex;justify-content:center;padding:20px 16px 24px}
.bt-im-qr-empty{display:flex;flex-direction:column;align-items:center;gap:10px;padding:8px 0}
.bt-im-qr-box{display:flex;flex-direction:column;align-items:center;gap:12px}
.bt-im-qr-frame{position:relative;width:184px;height:184px;padding:8px;box-sizing:border-box;border-radius:12px;background:var(--bt-qr-paper);box-shadow:inset 0 0 0 1px var(--bt-line)}
.bt-im-qr-paper{fill:var(--bt-qr-paper)}
.bt-im-qr-ink{fill:var(--bt-qr-ink)}
.bt-im-qr{display:block;width:100%;height:100%;animation:bt-veil-in .22s ease-out}
.bt-im-qr-blank{position:relative;overflow:hidden;display:block;width:100%;height:100%;border-radius:6px;background:var(--bt-hover)}
.bt-im-qr-blank::after{content:'';position:absolute;inset:0;background:linear-gradient(100deg,transparent 20%,var(--bt-active) 50%,transparent 80%);transform:translateX(-100%);animation:bt-im-sheen 1.4s linear infinite}
.bt-im-qr-box[data-state=expired] .bt-im-qr-blank::after,.bt-im-qr-box[data-state=error] .bt-im-qr-blank::after,body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-im-qr-blank::after{animation:none;display:none}
@keyframes bt-im-sheen{0%{transform:translateX(-100%)}100%{transform:translateX(100%)}}
.bt-im-qr-done{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;border-radius:12px;background:color-mix(in srgb,var(--bt-qr-paper) 82%,transparent);color:var(--bt-green)}
.bt-im-qr-done svg{width:40px;height:40px}
.bt-im-qr-caption{margin:0;font-size:13px;line-height:18px;color:var(--bt-ink-2);text-align:center}
.bt-im-qr-box[data-state=error] .bt-im-qr-caption{color:var(--bt-danger);max-width:320px}
.bt-im-chat-copy{gap:3px}
.bt-im-chat-head{display:flex;align-items:center;gap:8px;min-width:0}
.bt-im-chat-id{display:inline-flex;max-width:100%;min-width:0;font-family:var(--bt-mono);font-size:11px;line-height:16px;color:var(--bt-ink-3)}
.bt-im-chat .bt-set-control{gap:8px}
.bt-im-danger:hover{color:var(--bt-danger)}
.bt-im-danger[data-confirm]{color:var(--bt-danger);background:var(--bt-danger-soft)}
.bt-im-remove{justify-content:center;color:var(--bt-danger)}
.bt-im-dialog-body{margin:0;padding:12px 16px 4px;font-size:13px;line-height:20px;color:var(--bt-ink-2)}
.bt-im-danger-btn{background:var(--bt-danger);color:var(--bt-danger-ink)}
.bt-im-danger-btn:hover:not(:disabled){background:color-mix(in srgb,var(--bt-danger) 88%,var(--bt-ink))}
@container (max-width:440px){.bt-im-control{flex:none;width:100%;justify-content:flex-start}.bt-im-field .bt-im-control>.bt-input,.bt-im-field .bt-im-control>.bt-im-secret,.bt-im-target{max-width:100%}.bt-im-head,.bt-im-request,.bt-im-failed-row{flex-direction:row;flex-wrap:wrap;align-items:center;gap:8px 12px}.bt-im-head>.bt-set-copy,.bt-im-request>.bt-set-copy,.bt-im-failed-row>.bt-set-copy{width:auto;flex:1 1 150px;min-width:0}.bt-im-head>.bt-set-control,.bt-im-request>.bt-set-control,.bt-im-failed-row>.bt-set-control{margin-left:auto;justify-content:flex-end}.bt-im-account{flex-direction:row;align-items:center}.bt-im-account>.bt-set-copy{width:auto;flex:1 1 0%;min-width:0}}
@media (max-width:768px){.bt-im-control{flex:none;width:100%;justify-content:flex-start}.bt-im-field .bt-im-control>.bt-input,.bt-im-field .bt-im-control>.bt-im-secret,.bt-im-target{max-width:100%}.bt-im-head,.bt-im-request,.bt-im-failed-row{flex-direction:row;flex-wrap:wrap;align-items:center;gap:8px 12px}.bt-im-head>.bt-set-copy,.bt-im-request>.bt-set-copy,.bt-im-failed-row>.bt-set-copy{width:auto;flex:1 1 150px;min-width:0}.bt-im-head>.bt-set-control,.bt-im-request>.bt-set-control,.bt-im-failed-row>.bt-set-control{margin-left:auto;justify-content:flex-end}.bt-im-account{flex-direction:row;align-items:center}.bt-im-account>.bt-set-copy{width:auto;flex:1 1 0%;min-width:0}}
@media (prefers-reduced-motion:reduce){.bt-im-dot,.bt-im-qr-blank::after,.bt-im-qr{animation:none}}
`
