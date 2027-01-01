import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ApiIcon, BlocksIcon, ChatsIcon, ChevronLeftIcon, ClockIcon, CompassIcon, ConnectorIcon, GaugeIcon, GearIcon, GlobeIcon, InfoIcon, KeyboardIcon, LayersIcon, MicIcon, MonitorIcon, OverviewIcon, PaletteIcon, PeopleIcon, PersonIcon, PhoneIcon, PuzzleIcon, SearchIcon, SendIcon, ShieldIcon, SlidersIcon, TerminalIcon, WaveIcon } from './icons.js'
import { IconAgentPresetOutlineMedium, IconArchiveOutlineMedium, IconSettingsOutlineMedium, IconUserOutlineMedium } from './dsh-primitives.js'
import { useInert } from './overlay-hooks.js'
export { settingsOwnsKeyboard } from './overlay-hooks.js'
import { useScrollFade } from './ui/scroll-fade.js'
import { useGlide } from './motion.js'
import { pageMove, pageTransition } from './page-transition.js'
import { KeyIcon } from './secret-card.js'
import { FeedbackIcon } from './feedback.js'
import { SettingsTour, canAutoStartTour, hasSectionTour, markTourSeen, measureSpotlightElement } from './settings-tour.js'
import { isLocalRoute } from '../shared/agent-routes.js'
import { t } from './i18n.js'
import { closeActiveQuotaPopover, warmClientQuotas } from './quota-strip.js'
import { OverviewPage, UsagePage } from './settings-pages.js'
import { settingSelector } from './settings-live.js'
import { dshPages, hasSection, PageBoundary, settingsPage, settingsPageAvailable, settingsRoute, settingsRoutePage } from './settings-part.js'
export { dshPages, GeneralPage, settingsPageAvailable } from './settings-part.js'

// The settings pages: a nav rail beside the page, under the window's one input
// (settings-intent.js). A domain with several parts shows them as discrete tabs; every
// existing openSettings(page, id) route resolves to its group and opens its tab directly.
const NAV_GROUPS = [
  { id: 'overview', label: 'Overview', icon: 'overview', pages: [['overview', 'Overview']], section: 'top' },
  { id: 'account', label: 'Account', icon: 'account', pages: [['account', 'Account']], section: 'app' },
  { id: 'general', label: 'General', icon: 'general', pages: [['general', 'General'], ['voice', 'Voice'], ['shortcuts', 'Shortcuts']], section: 'app' },
  { id: 'appearance', label: 'Appearance', icon: 'appearance', pages: [['appearance', 'Appearance']], section: 'app' },
  {
    id: 'models',
    label: 'Models',
    icon: 'models',
    pages: [['models', 'Providers'], ['local-agents', 'Local agents'], ['bot-models', 'Bot models'], ['deepseek-services', 'DeepSeek services']],
    section: 'team',
  },
  {
    id: 'team',
    label: 'Team',
    icon: 'bots',
    pages: [['bots', 'Bots'], ['groups', 'Group chats'], ['schedules', 'Scheduled tasks']],
    section: 'team',
  },
  { id: 'plugins', label: 'Extensions', icon: 'plugins', pages: [['plugins', 'Plugins'], ['connectors', 'Connectors']], section: 'team' },
  { id: 'connect', label: 'Connect', icon: 'connectors', pages: [['im', 'IM'], ['phone', 'Phone'], ['api', 'API']], section: 'team' },
  {
    id: 'tools',
    label: 'Tools',
    icon: 'capabilities',
    pages: [['computer', 'Computer use'], ['browser', 'Browser'], ['web-search', 'Web search'], ['capabilities', 'Capabilities'], ['secrets', 'Secrets']],
    section: 'team',
  },
  { id: 'usage', label: 'Usage', icon: 'usage', pages: [['usage', 'Usage']], section: 'more' },
  {
    id: 'about',
    label: 'About DS Bot',
    icon: 'about',
    pages: [['about', 'About'], ['privacy', 'Privacy'], ['feedback', 'Feedback']],
    section: 'last',
  },
]

const DSH_ICONS = { account: IconUserOutlineMedium, 'agent-presets': IconAgentPresetOutlineMedium, plugins: PuzzleIcon, 'archived-sessions': IconArchiveOutlineMedium }
const PAGE_ICONS = { guide: CompassIcon, general: GearIcon, voice: MicIcon, bots: PeopleIcon, groups: ChatsIcon, usage: GaugeIcon, overview: OverviewIcon, account: PersonIcon, shortcuts: KeyboardIcon, appearance: PaletteIcon, models: SlidersIcon, 'bot-models': LayersIcon, 'local-agents': TerminalIcon, connectors: ConnectorIcon, im: SendIcon, phone: PhoneIcon, api: ApiIcon, capabilities: BlocksIcon, 'deepseek-services': WaveIcon, browser: GlobeIcon, 'web-search': SearchIcon, plugins: PuzzleIcon, computer: MonitorIcon, schedules: ClockIcon, secrets: KeyIcon, privacy: ShieldIcon, feedback: FeedbackIcon, about: InfoIcon }

const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

/**
 * The rail and the page, drawn into the Settings window (`frameRef`, its `.bt-settings` box).
 * @param {object} props
 * @param {boolean} [props.leaving] - the window plays its exit and takes no input
 * @param {object | null} [props.arrival] - the hit the input opened the pages on, or sent them to
 * @param {boolean} [props.covered] - what the input found lies over the page
 * @param {() => void} [props.onMove] - every trip to a page, so the input lets go of its words
 */
export function SettingsPages({ page, id, roster, actions: hostActions, useUpdate, leaving = false, dsh, arrival = null, covered = false, deviceSaves = 0, frameRef: dialogRef, handleRef, onMove, close: closeWindow = hostActions.closeSettings }) {
  // Warm host and client local-agent quota caches as soon as Settings opens so Models →
  // Local agents and Usage show readings with zero wait. The proxy below passes
  // `providers` through unchanged, so the host's own reference keys the effect.
  useEffect(() => {
    if (leaving) {
      closeActiveQuotaPopover()
      return
    }
    if (hostActions.providers !== undefined) warmClientQuotas()
  }, [leaving, hostActions.providers])
  const [error, setError] = useState('')
  const [advancedToken, setAdvancedToken] = useState(0)
  const [moreColorsToken, setMoreColorsToken] = useState(0)
  const [shortcutsResetToken, setShortcutsResetToken] = useState(0)
  const [settingFocusToken, setSettingFocusToken] = useState(0)
  const [localSubviews, setLocalSubviews] = useState(() => new Set())
  const setLocalSubview = useCallback((pageKey, open) => {
    setLocalSubviews((prev) => {
      if (prev.has(pageKey) === open) return prev
      const next = new Set(prev)
      if (open) next.add(pageKey)
      else next.delete(pageKey)
      return next
    })
  }, [])
  const [searchSpot, setSearchSpot] = useState(null)
  const highlightedRef = useRef({ el: null, pageKey: null, fadeTimer: 0, clearTimer: 0, stopTrack: null })
  const clearSearchHighlight = useCallback(() => {
    const cur = highlightedRef.current
    clearTimeout(cur.fadeTimer)
    clearTimeout(cur.clearTimer)
    cur.stopTrack?.()
    cur.el?.removeAttribute?.('data-search-focus')
    highlightedRef.current = { el: null, pageKey: null, fadeTimer: 0, clearTimer: 0, stopTrack: null }
    setSearchSpot(null)
  }, [])
  const [tour, setTour] = useState(() => (!leaving && !covered && !arrival?.page && (!page || page === 'overview' || page === 'general' || page === 'guide') && !id && canAutoStartTour() ? { mode: 'full', nonce: 1 } : null))
  const scrollRef = useRef(null)
  const pluginsView = useRef(null)
  const connectorStateRef = useRef({ nav: null, scrollTop: null })
  const tourNonceRef = useRef(1)
  const tourRef = useRef(tour)
  tourRef.current = tour
  const tourNavTargetsRef = useRef(new Set())
  const tourOriginRef = useRef({ nonce: 0, shown: null, id: null })
  // Every move to another page, from the rail or from a page, runs as one view transition
  // (page-transition.js). A walkthrough moves the page under its own spotlight, so its
  // steps change in place.
  const transition = useMemo(() => pageTransition(), [])
  const routeRef = useRef({ page, id })
  routeRef.current = { page, id }
  const askedRef = useRef(null)
  // Each explicit trip to a page counts, so going again to the part already routed (or to
  // the first part of the open domain) still scrolls to it. The count moves with the route,
  // inside the change, so the old page does not scroll before it is captured.
  const [jump, setJump] = useState(0)
  const navigate = useMemo(() => (route, counted) => {
    const [nextPage = 'general', nextId = null] = route
    onMove?.()
    const apply = () => {
      if (counted) setJump(count => count + 1)
      return hostActions.openSettings(...route)
    }
    const same = asked => asked?.page === nextPage && (asked.id ?? null) === nextId
    if (nextPage !== 'connectors' || !nextId) connectorStateRef.current.nav = null
    if (nextPage !== 'connectors') connectorStateRef.current.connect = null
    if (nextPage !== 'connectors' || counted) connectorStateRef.current.scrollTop = null
    if (tourRef.current || same(routeRef.current)) {
      // Back to where the page already is: a change on its way elsewhere is dropped.
      if (transition.busy() && !same(askedRef.current)) {
        connectorStateRef.current.nav = null
        connectorStateRef.current.connect = null
        transition.cancel()
      }
      return apply()
    }
    // A second click on the way to the same page: the change under way brings it.
    if (transition.busy() && same(askedRef.current)) return undefined
    askedRef.current = { page: nextPage, id: nextId }
    transition.start(apply)
    return undefined
  }, [hostActions, transition, onMove])
  const update = useUpdate?.(value => value) ?? {}
  const takeOverRef = useRef(null)
  const startTour = useCallback((mode) => {
    closeActiveQuotaPopover()
    clearSearchHighlight()
    tourNavTargetsRef.current.clear()
    if (mode !== 'full') takeOverRef.current?.()
    tourNonceRef.current += 1
    setTour({ mode, nonce: tourNonceRef.current })
  }, [clearSearchHighlight])
  const dismissTour = useCallback(() => {
    tourNavTargetsRef.current.clear()
    if (tourRef.current?.mode === 'full') markTourSeen()
    setTour(null)
  }, [])
  const actions = useMemo(
    () => new Proxy(hostActions, {
      get: (target, key) => (key === 'openSettings'
        ? (...route) => {
            if (tourRef.current) dismissTour()
            return navigate(route, false)
          }
        : target[key]),
    }),
    [hostActions, navigate, dismissTour],
  )
  useLayoutEffect(() => { if (leaving) transition.cancel() }, [leaving, transition])
  // Closing Settings under a first walkthrough counts as having seen it.
  const close = useCallback(() => {
    connectorStateRef.current.nav = null
    connectorStateRef.current.connect = null
    connectorStateRef.current.scrollTop = null
    dismissTour()
    closeWindow()
  }, [dismissTour, closeWindow])
  useLayoutEffect(() => {
    if (!handleRef) return undefined
    handleRef.current = { dismissTour }
    return () => { handleRef.current = null }
  }, [handleRef, dismissTour])
  // What the input found lies over the page: nothing on the page keeps pointing at itself.
  useEffect(() => {
    if (!covered) return
    closeActiveQuotaPopover()
    clearSearchHighlight()
    if (tourRef.current) dismissTour()
  }, [covered, clearSearchHighlight, dismissTour])
  const go = useCallback((nextPage, nextId) => navigate(nextId === undefined ? [nextPage] : [nextPage, nextId], true), [navigate])
  const goForTour = useCallback((nextPage, nextId) => {
    tourNavTargetsRef.current.add(nextPage)
    return go(nextPage, nextId)
  }, [go])
  const [narrowNav, setNarrowNav] = useState(() => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 768px)').matches : false))
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const queryList = window.matchMedia('(max-width: 768px)')
    const sync = () => setNarrowNav(queryList.matches)
    sync()
    queryList.addEventListener?.('change', sync)
    return () => queryList.removeEventListener?.('change', sync)
  }, [])
  const run = useCallback(promise => Promise.resolve(promise)
    .then(() => { setError(''); return true })
    .catch(failure => { setError(failure?.message ?? String(failure)); return false }), [])

  const hasProviders = actions.providers !== undefined
  const hasServices = actions.deepseekServices !== undefined
  const hasVoice = actions.voiceStatus !== undefined
  const hasAnyAccount = hasSection(dsh, 'account') || typeof actions.cloudAuthStatus === 'function'
  const hasWebSearch = hasSection(dsh, 'web-search')
  const ownWindow = dsh?.ownWindow ?? (dsh === undefined)
  const pageAvailable = settingsPageAvailable({ actions, dsh })
  const groups = useMemo(() => NAV_GROUPS.map(group => ({
    ...group,
    pages: group.pages.filter(([key]) => pageAvailable(key)),
  })).filter(group => group.pages.length > 0), [hasProviders, hasServices, hasVoice, hasAnyAccount, hasWebSearch, ownWindow])

  const extra = dshPages(dsh)
  const opened = settingsRoute({ page, id, roster, actions, dsh })
  const { shown, section, bot, room, creatingBot, provider: providerRoute, connector: connectorRoute, connectorEntry, engine: enginePlugins, depth } = opened
  const connectorAppId = connectorRoute?.startsWith('app:') ? connectorRoute.slice(4) : null
  const isDiagRoute = opened.diagnostics !== null
  const diagSubTarget = opened.diagnostics
  const activeGroup = section ? null : groups.find(group => group.pages.some(([key]) => key === shown)) ?? groups[0]
  const usageFocus = shown === 'usage' && id ? id : null
  const atHome = shown === 'overview'
  const connectorLabel = connectorRoute === 'custom'
    ? t('Other MCP server')
    : connectorAppId === 'mail'
      ? t('Mailbox')
      : connectorEntry?.name ?? null
  const label = section ? (extra.length > 1 ? t('Engine') : section.label) : creatingBot ? t('New Bot') : connectorLabel ?? (enginePlugins ? t('Engine plugins') : atHome && narrowNav ? t('Settings') : t(activeGroup.label))
  // Phone width: the rail hides and Overview lists the pages, so each page leads back there.
  const back = bot || creatingBot ? t('Back to Bots') : room ? t('Back to group chats') : usageFocus ? t('All usage') : providerRoute ? t('Back to models') : connectorRoute ? t('Back to Connectors') : enginePlugins ? t('Back to Plugins') : narrowNav && !atHome ? t('Settings') : null
  const goBack = () => {
    pendingSettingRef.current = null
    clearSearchHighlight()
    actions.openSettings(depth > 0 || usageFocus ? shown : 'overview')
  }
  const navKey = section ? 'engine' : activeGroup.id
  const lookPrefs = roster?.prefs?.appearance
  const layoutSyncKey = `${lookPrefs?.fontSize ?? ''}:${lookPrefs?.lineHeight ?? ''}:${lookPrefs?.density ?? ''}:${lookPrefs?.font ?? ''}:${t('Appearance')}`
  const nav = useGlide(navKey, { axis: 'y', syncKey: layoutSyncKey })
  useEffect(() => {
    nav.box.current?.querySelector('[aria-current=page]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [navKey])

  const usableModels = (roster.models ?? []).filter(entry => entry.needsKey !== true && !isLocalRoute(entry.ref))
  const needsModel = hasProviders && usableModels.length === 0
  const keyMissing = (roster.models ?? []).some(entry => entry.needsKey === true && (roster.bots ?? []).some(one => (one.model ?? one.appliedModel) === entry.ref))
  const phoneConnected = Boolean(roster.phone?.on && roster.phone?.status === 'online' && (roster.phone?.phones ?? []).some(entry => entry.connected))

  const pickHit = (hit) => {
    if (!hit) return
    if (tourRef.current) dismissTour()
    if (hit.expandAdvanced) {
      pendingAdvancedScroll.current = true
      setAdvancedToken(token => token + 1)
    }
    if (hit.expandColorsMore) setMoreColorsToken(token => token + 1)
    if (hit.page === 'shortcuts' && hit.settingId) setShortcutsResetToken(token => token + 1)
    if (hit.settingId) {
      pendingSettingRef.current = { page: hit.page, settingId: hit.settingId, highlighted: false }
      setSettingFocusToken(token => token + 1)
    } else {
      pendingSettingRef.current = null
    }
    if (hit.page === 'dsh') go('dsh', hit.dshId)
    else go(hit.page, hit.target)
  }

  useEffect(() => {
    if (leaving) return
    if (arrival?.tour) startTour('full')
    else if (arrival?.page) pickHit(arrival)
  }, [arrival])

  // Multi-part domains and multi-section Engine groups show a discrete ARIA tab bar.
  const domainPages = !section && depth === 0 && activeGroup.pages.length > 1 ? activeGroup.pages : null
  const engineTabs = section && extra.length > 1 ? extra : null
  const tabItems = domainPages
    ? domainPages.map(([key, partLabel]) => ({ key, label: t(partLabel), route: [key] }))
    : engineTabs
      ? engineTabs.map(row => ({ key: `dsh-${row.id}`, label: row.label, route: ['dsh', row.id], sectionRow: row }))
      : null
  const tabbed = Boolean(tabItems)
  const partKeys = tabItems ? tabItems.map(item => item.key) : []
  const mountedPages = useMemo(() => [shown], [shown])
  const activePart = domainPages ? shown : engineTabs ? `dsh-${section.id}` : null
  const anchors = useGlide(activePart ?? '', { axis: 'x', selector: '[aria-selected="true"]', syncKey: layoutSyncKey })
  const tabRefs = useRef(new Map())
  useScrollFade(anchors.box, { axis: 'x', active: tabbed, syncKey: partKeys.join(',') })
  // Phone width: the tab row scrolls sideways, so the current one stays in view.
  useEffect(() => {
    anchors.box.current?.querySelector?.('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activePart])

  // A page enters from the right when it is one level in, from the left when it comes
  // back out, and fades gently beside it. Usage keeps its own entrance and its data across
  // its own levels, so they share one page.
  const domainKey = section ? 'engine' : activeGroup.id
  const pageKey = `${shown}:${bot?.id ?? (creatingBot ? 'new' : null) ?? room?.id ?? section?.id ?? providerRoute ?? connectorRoute ?? (enginePlugins ? 'dsh' : shown === 'schedules' ? (id ?? '') : '')}`
  // The tab switched to via the tab bar; the route it sets preserves any saved part request.
  const tabSwitch = useRef(null)
  // A request a part opened with (a search's model preset, a new-task link, a Bot filter) stays
  // with the part while the user moves between the domain's tabs; a new request replaces it,
  // and another domain or an explicit direct route (like "Show all") clears it.
  const requests = useRef({ domainKey, route: null, parts: {} })
  if (requests.current.domainKey !== domainKey) requests.current = { domainKey, route: null, parts: {} }
  const route = `${shown}|${id ?? ''}|${jump}`
  if (requests.current.route !== route) {
    requests.current.route = route
    if (shown === 'bot-models' || shown === 'schedules') {
      if (id) requests.current.parts[shown] = { key: `${shown}:${id}:${jump}`, id }
      else if (tabSwitch.current !== shown) delete requests.current.parts[shown]
    }
    tabSwitch.current = null
  }
  const request = part => requests.current.parts[part]
  // Clear a consumed or dismissed request id while keeping its React key stable so the
  // active page does not remount on re-render, and a tab round-trip does not replay it.
  const clearRequest = part => {
    const cur = requests.current.parts[part]
    if (cur) requests.current.parts[part] = { key: cur.key, id: null }
  }
  useEffect(() => {
    setError('')
    const cur = highlightedRef.current
    if (cur.el && cur.pageKey !== pageKey) clearSearchHighlight()
  }, [pageKey, clearSearchHighlight])
  useEffect(() => {
    if (leaving) {
      pendingSettingRef.current = null
      connectorStateRef.current.nav = null
      connectorStateRef.current.connect = null
      connectorStateRef.current.scrollTop = null
      clearSearchHighlight()
    }
  }, [leaving, clearSearchHighlight])
  useEffect(() => {
    if (shown !== 'general') {
      pendingAdvancedScroll.current = false
      if (advancedToken !== 0) setAdvancedToken(0)
    }
    if (shown !== 'appearance' && moreColorsToken !== 0) setMoreColorsToken(0)
  }, [shown])
  // Dismiss any active guide once the user drills into a detail view, create flow, or engine
  // section, or when an external route change moves away from the tour's current page/part;
  // section guides also dismiss when their page is no longer mounted.
  useEffect(() => {
    if (!tour) {
      tourOriginRef.current = { nonce: 0, shown: null, id: null }
      tourNavTargetsRef.current.clear()
      return
    }
    const routeId = id ?? null
    if (tour.mode === 'full') {
      if (tourNavTargetsRef.current.has(shown) && !section && depth === 0) {
        tourOriginRef.current = { nonce: tour.nonce, shown, id: routeId }
        tourNavTargetsRef.current.delete(shown)
        return
      }
      if (!section && depth === 0) {
        if (tourOriginRef.current.nonce !== tour.nonce) {
          tourOriginRef.current = { nonce: tour.nonce, shown, id: routeId }
        } else if (tourOriginRef.current.shown !== shown || tourOriginRef.current.id !== routeId) {
          dismissTour()
        }
      } else if (tourOriginRef.current.nonce === tour.nonce) {
        dismissTour()
      }
      return
    }
    if (section || depth > 0 || !mountedPages.includes(tour.mode)) {
      dismissTour()
      return
    }
    if (tourOriginRef.current.nonce !== tour.nonce) {
      tourOriginRef.current = { nonce: tour.nonce, shown, id: routeId }
    } else if (tourOriginRef.current.shown !== shown || tourOriginRef.current.id !== routeId) {
      dismissTour()
    }
  }, [tour, section, depth, mountedPages, shown, id, dismissTour])

  // Opening a part scrolls to it, the first part to the top; a page's own data can still
  // arrive and move it, so the jump repeats once the page has settled unless the user
  // scrolled meanwhile. An anchor scrolls smoothly on its own and holds until arrival.
  const userScrolled = useRef(false)
  const pendingAdvancedScroll = useRef(false)
  const pendingSettingRef = useRef(null)
  useEffect(() => () => {
    const cur = highlightedRef.current
    clearTimeout(cur.fadeTimer)
    clearTimeout(cur.clearTimer)
    cur.stopTrack?.()
    cur.el?.removeAttribute?.('data-search-focus')
  }, [])
  const syncSearchSpot = (el) => {
    const dialogEl = dialogRef.current
    if (!el || !dialogEl || el.isConnected === false) {
      if (highlightedRef.current.el === el) clearSearchHighlight()
      else setSearchSpot(null)
      return
    }
    const measured = measureSpotlightElement(dialogEl, el)
    setSearchSpot(prev => {
      if (!measured) return null
      if (prev && prev.left === measured.left && prev.top === measured.top && prev.width === measured.width && prev.height === measured.height) return prev
      return { ...measured, leaving: Boolean(prev?.leaving) }
    })
  }
  const flashSetting = (el) => {
    if (!el?.setAttribute) return
    clearSearchHighlight()
    el.setAttribute('data-search-focus', '')
    const dialogEl = dialogRef.current
    let raf = 0
    const track = () => {
      if (highlightedRef.current.el !== el) return
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      if (typeof requestAnimationFrame === 'function') {
        raf = requestAnimationFrame(() => {
          if (highlightedRef.current.el === el) syncSearchSpot(el)
        })
      } else {
        syncSearchSpot(el)
      }
    }
    const onResize = () => track()
    const onScroll = () => track()
    if (typeof window !== 'undefined') window.addEventListener?.('resize', onResize)
    dialogEl?.addEventListener?.('scroll', onScroll, true)
    const stopTrack = () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      if (typeof window !== 'undefined') window.removeEventListener?.('resize', onResize)
      dialogEl?.removeEventListener?.('scroll', onScroll, true)
    }
    const fadeTimer = setTimeout(() => {
      if (highlightedRef.current.el !== el) return
      setSearchSpot(prev => (prev ? { ...prev, leaving: true } : null))
    }, 1900)
    const clearTimer = setTimeout(() => {
      if (highlightedRef.current.el !== el) return
      clearSearchHighlight()
    }, 2250)
    highlightedRef.current = { el, pageKey, fadeTimer, clearTimer, stopTrack }
    syncSearchSpot(el)
    track()
  }
  const findSettingEl = (box, settingId) => {
    const selector = settingSelector(box, settingId)
    return selector === undefined ? null : box.querySelector(selector)
  }
  const scrollToSetting = () => {
    const req = pendingSettingRef.current
    if (!req) return false
    const box = scrollRef.current ?? dialogRef.current?.querySelector?.('.bt-settings-scroll')
    const target = findSettingEl(box, req.settingId)
    if (!box || !target) return false
    const offset = Math.min(96, Math.round((box.clientHeight || 400) * 0.22))
    const top = target.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - offset
    box.scrollTo?.({ top: Math.max(0, top), behavior: 'auto' })
    if (!req.highlighted) {
      req.highlighted = true
      flashSetting(target)
    } else if (highlightedRef.current.el === target) {
      syncSearchSpot(target)
    }
    return true
  }
  const scrollToAdvanced = () => {
    if (pendingSettingRef.current && scrollToSetting()) return true
    const box = scrollRef.current ?? dialogRef.current?.querySelector?.('.bt-settings-scroll')
    const target = box?.querySelector?.('[data-tour="advanced"]')
    if (!box || !target) return false
    const top = target.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 16
    box.scrollTo?.({ top: Math.max(0, top), behavior: 'auto' })
    return true
  }
  const diagOpenToken = isDiagRoute ? jump + 1 : 0
  useEffect(() => {
    if (shown !== 'plugins' || enginePlugins || !isDiagRoute) return undefined
    userScrolled.current = false
    let stopped = false
    const scrollToDiag = () => {
      if (stopped || userScrolled.current) return
      const box = dialogRef.current?.querySelector?.('.bt-settings-scroll')
      const target = (diagSubTarget ? box?.querySelector?.(`[data-diagnostic-item="${diagSubTarget}"]`) : null)
        ?? box?.querySelector?.('[data-engine-diagnostics]')
      if (!box || !target) return
      const top = target.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 16
      box.scrollTo?.({ top: Math.max(0, top), behavior: 'auto' })
    }
    const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(scrollToDiag) : 0
    const later = setTimeout(scrollToDiag, 350)
    let observer = null
    let stopObserve = 0
    const box = dialogRef.current?.querySelector?.('.bt-settings-scroll')
    if (box && typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => {
        if (stopped || userScrolled.current) { observer?.disconnect(); observer = null; return }
        scrollToDiag()
      })
      if (box.firstElementChild) observer.observe(box.firstElementChild)
      else observer.observe(box)
      stopObserve = setTimeout(() => { observer?.disconnect(); observer = null }, 2500)
    }
    return () => {
      stopped = true
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      clearTimeout(later)
      clearTimeout(stopObserve)
      observer?.disconnect()
    }
  }, [shown, enginePlugins, isDiagRoute, diagSubTarget, diagOpenToken])
  useEffect(() => {
    if (shown !== 'general' || advancedToken === 0 || !pendingAdvancedScroll.current) return undefined
    userScrolled.current = false
    const settle = () => {
      if (userScrolled.current || !pendingAdvancedScroll.current) return
      scrollToAdvanced()
    }
    const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(settle) : 0
    const later = setTimeout(settle, 450)
    let observer = null
    let stopObserve = 0
    const box = scrollRef.current ?? dialogRef.current?.querySelector?.('.bt-settings-scroll')
    if (box && typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => {
        if (userScrolled.current || !pendingAdvancedScroll.current) { observer?.disconnect(); observer = null; return }
        settle()
      })
      const targets = [...(box.querySelectorAll?.('[data-part]') ?? [])]
      if (targets.length > 0) {
        for (const el of targets) observer.observe(el)
      } else if (box.firstElementChild) {
        observer.observe(box.firstElementChild)
      } else {
        observer.observe(box)
      }
      stopObserve = setTimeout(() => {
        observer?.disconnect()
        observer = null
        pendingAdvancedScroll.current = false
      }, 3000)
    } else {
      stopObserve = setTimeout(() => { pendingAdvancedScroll.current = false }, 3000)
    }
    return () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      clearTimeout(later)
      clearTimeout(stopObserve)
      observer?.disconnect()
    }
  }, [shown, advancedToken])
  useEffect(() => {
    if (settingFocusToken === 0 || !pendingSettingRef.current) return undefined
    const req = pendingSettingRef.current
    if (shown !== req.page) return undefined
    userScrolled.current = false
    const settle = () => {
      if (userScrolled.current || pendingSettingRef.current !== req) return
      scrollToSetting()
    }
    settle()
    const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(settle) : 0
    const later = setTimeout(settle, 380)
    let observer = null
    let stopObserve = 0
    const box = scrollRef.current ?? dialogRef.current?.querySelector?.('.bt-settings-scroll')
    if (box && typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => {
        if (userScrolled.current || pendingSettingRef.current !== req) { observer?.disconnect(); observer = null; return }
        settle()
      })
      const children = [...(box.children ?? [])]
      if (children.length > 0) for (const el of children) observer.observe(el)
      else if (box.firstElementChild) observer.observe(box.firstElementChild)
      else observer.observe(box)
      stopObserve = setTimeout(() => {
        observer?.disconnect()
        observer = null
        if (pendingSettingRef.current === req) pendingSettingRef.current = null
      }, 2400)
    } else {
      stopObserve = setTimeout(() => {
        if (pendingSettingRef.current === req) pendingSettingRef.current = null
      }, 2400)
    }
    return () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      clearTimeout(later)
      clearTimeout(stopObserve)
      observer?.disconnect()
    }
  }, [shown, pageKey, jump, settingFocusToken])
  useEffect(() => {
    if (shown !== 'connectors' || connectorRoute) return undefined
    if (typeof connectorStateRef.current.scrollTop !== 'number') return undefined
    userScrolled.current = false
    const restore = () => {
      if (userScrolled.current) return
      if (pendingSettingRef.current && scrollToSetting()) return
      const saved = connectorStateRef.current.scrollTop
      const box = scrollRef.current
      if (typeof saved !== 'number' || !box) return
      box.scrollTo?.({ top: Math.max(0, saved), behavior: 'auto' })
    }
    const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(restore) : 0
    const later = setTimeout(() => {
      restore()
      if (typeof ResizeObserver !== 'function') connectorStateRef.current.scrollTop = null
    }, 420)
    let observer = null
    let stopObserve = 0
    const box = scrollRef.current
    if (box && typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => {
        if (userScrolled.current) { observer?.disconnect(); observer = null; return }
        restore()
      })
      if (box.firstElementChild) observer.observe(box.firstElementChild)
      else observer.observe(box)
      stopObserve = setTimeout(() => {
        observer?.disconnect()
        observer = null
        connectorStateRef.current.scrollTop = null
      }, 3000)
    }
    return () => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      clearTimeout(later)
      clearTimeout(stopObserve)
      observer?.disconnect()
    }
  }, [shown, connectorRoute, pageKey, jump])
  const takeOver = () => {
    userScrolled.current = true
    pendingAdvancedScroll.current = false
    pendingSettingRef.current = null
    if (!connectorRoute) connectorStateRef.current.scrollTop = null
  }
  takeOverRef.current = takeOver
  const goPart = (item) => {
    if (tourRef.current) dismissTour()
    pendingSettingRef.current = null
    connectorStateRef.current.scrollTop = null
    clearSearchHighlight()
    userScrolled.current = false
    pendingAdvancedScroll.current = false
    if (item.key !== activePart) {
      if (item.route.length === 1) tabSwitch.current = item.route[0]
      actions.openSettings(...item.route)
    }
  }
  const onAnchorKeyDown = (event) => {
    if (!tabItems) return
    const currentIndex = partKeys.indexOf(activePart ?? shown)
    if (currentIndex < 0) return
    let nextIndex = -1
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % partKeys.length
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + partKeys.length) % partKeys.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = partKeys.length - 1
    if (nextIndex < 0) return
    event.preventDefault()
    const nextItem = tabItems[nextIndex]
    goPart(nextItem)
    tabRefs.current.get(nextItem.key)?.focus?.({ preventScroll: true })
  }

  // Where the page sits: its rail entry, its level and its tab. A change of page takes
  // the way from the last place; a page that mounts inside a view transition leaves the
  // motion to it, so its own entrance below does not play twice.
  // The rail in groups: the app itself, the team and what it works with, then the rest with
  // the engine's own pages consolidated under Engine.
  const railGroups = [['top'], ['app'], ['team'], ['more', 'engine', 'last']].map(sections => sections.flatMap(name => (name === 'engine'
    ? (extra.length > 0 ? [{ key: 'engine', engine: true }] : [])
    : groups.filter(group => group.section === name).map(group => ({ key: group.id, group }))))).filter(items => items.length > 0)
  const railOrder = railGroups.flatMap(items => items.map(({ key }) => key))
  const place = { key: pageKey, nav: navKey, navIndex: railOrder.indexOf(navKey), depth, tab: tabbed ? partKeys.indexOf(activePart) : -1 }
  const moveRef = useRef({ place, move: null, held: false })
  if (moveRef.current.place.key !== pageKey) {
    moveRef.current = { place, move: pageMove(moveRef.current.place, place), held: transition.pending() }
  }
  const dataMove = moveRef.current.held ? undefined : moveRef.current.move ?? undefined
  const landed = useRef(pageKey)
  useLayoutEffect(() => {
    const moved = landed.current !== pageKey
    landed.current = pageKey
    // Only the page in view can hold the change: Usage stays mounted, hidden, when another is open.
    transition.land(moved ? moveRef.current.move ?? 'swap' : null, dialogRef.current?.querySelector('.bt-settings-main>.bt-settings-page, .bt-settings-usage:not([data-off])'))
  }, [page, id, pageKey, transition])
  useEffect(() => () => transition.cancel(), [transition])
  // Usage stays mounted from its first visit until Settings closes: coming back to it
  // shows the same page at once instead of loading it again. Meanwhile it keeps its
  // rendered state off screen (content-visibility).
  const [usageOpened, setUsageOpened] = useState(shown === 'usage')
  if (shown === 'usage' && !usageOpened) setUsageOpened(true)
  // Over a domain's parts the error stays at the top of the view, whichever part failed.
  const mainRef = useRef(null)
  const usageRef = useRef(null)
  useInert(mainRef, covered)
  useInert(usageRef, usageOpened && shown !== 'usage')
  const errorLine = error
    ? h('div', { className: tabbed ? 'bt-error bt-set-error-pin' : 'bt-error', role: 'alert', style: tabbed ? undefined : { padding: 0 } },
      h('span', null, error))
    : null

  const groupStatus = (groupId) => {
    if (groupId === 'models' && (needsModel || keyMissing)) return h('span', { className: 'bt-settings-dot', 'data-tone': 'warn', role: 'img', 'aria-label': t('Needs your attention') })
    if (groupId === 'connect' && phoneConnected) return h('span', { className: 'bt-settings-dot', 'data-tone': 'ok', role: 'img', 'aria-label': t('Phone online') })
    if (groupId === 'team' && (roster.bots?.length ?? 0) > 0) return h('span', { className: 'bt-settings-count' }, roster.bots.length)
    if (groupId === 'plugins' && roster.plugins?.pendingRestart) return h('span', { className: 'bt-settings-dot', 'data-tone': 'warn', role: 'img', 'aria-label': t('Restart required') })
    if (groupId === 'about' && update.available) return h('span', { className: 'bt-settings-chip' }, t('Update'))
    return null
  }

  const goUser = (nextPage, nextId) => {
    if (tourRef.current) dismissTour()
    pendingSettingRef.current = null
    clearSearchHighlight()
    go(nextPage, nextId)
  }

  const groupButton = (group) => {
    const active = !section && activeGroup.id === group.id
    return h('button', {
      key: group.id,
      type: 'button',
      className: 'bt-settings-item',
      'aria-current': active ? 'page' : undefined,
      onClick: () => goUser(group.pages[0][0]),
    },
    h(PAGE_ICONS[group.icon]),
    h('span', { className: 'bt-settings-label' }, t(group.label)),
    groupStatus(group.id))
  }
  const dshIcon = (row, size, active, fallback = h(DSH_ICONS[row.id] ?? IconSettingsOutlineMedium, { size })) => dsh.renderSlot('settings.section.icon', { size, active }, {
    only: row.id, fallback,
  })
  const singleExtra = extra.length === 1 ? extra[0] : null
  const guideKey = activePart ?? shown
  const showSectionGuide = !section && depth === 0 && !usageFocus && !localSubviews.has(guideKey) && hasSectionTour(guideKey)

  // Phone width: Overview's list of pages, in the rail's order.
  const homeGroups = railGroups.slice(1).map(items => ({
    key: items[0].key,
    items: items.map(({ key, group, engine }) => (engine
      ? {
        key: 'engine',
        label: singleExtra ? singleExtra.label : t('Engine'),
        icon: h('span', { className: 'bt-settings-icon' }, singleExtra ? dshIcon(singleExtra, 16, false) : h(IconSettingsOutlineMedium, { size: 16 })),
        page: 'dsh',
        id: extra[0].id,
      }
      : { key, label: t(group.label), iconKey: group.icon, page: group.pages[0][0] })),
  }))

  const env = {
    roster, actions, run, dsh, useUpdate, close, deviceSaves, jump, pluginsView, connectorStateRef, startTour: () => startTour('full'), dismissTour, onLocalSubviewChange: setLocalSubview,
    openAdvanced: advancedToken, openMoreColors: moreColorsToken, resetShortcuts: shortcutsResetToken,
    diagnostics: diagSubTarget, diagnosticsToken: diagOpenToken,
  }
  // Beside its siblings a part keeps what it was asked for; the plugin filter goes with the route.
  const partPage = key => settingsPage(key, request(key)?.id ?? (key === 'plugins' && shown === key ? id : null), {
    ...env,
    inlineFeedback: true,
    requestKey: request(key)?.key,
    onClearRequest: key === 'bot-models' || key === 'schedules' ? () => clearRequest(key) : undefined,
  })
  const beta = key => (key === 'phone' ? h('span', { className: 'bt-tag bt-tab-tag' }, t('Beta')) : null)

  const body = () => {
    if (shown === 'usage') return null
    return h('div', {
      key: pageKey,
      ref: scrollRef,
      role: tabbed ? 'tabpanel' : undefined,
      id: tabbed ? `bt-tabpanel-${activePart}` : undefined,
      'aria-labelledby': tabbed ? `bt-anchor-${activePart}` : undefined,
      className: tabbed ? 'bt-settings-scroll bt-settings-page bt-settings-parts' : 'bt-settings-scroll bt-settings-page',
      'data-move': dataMove,
      'data-page': shown,
      onWheel: takeOver,
      onTouchMove: takeOver,
      onKeyDown: (event) => { if (SCROLL_KEYS.has(event.key) || event.key === 'Enter') takeOver() },
      onPointerDownCapture: takeOver,
    },
      errorLine,
      h(PageBoundary, null,
        atHome ? h(OverviewPage, {
          roster, actions, run, icons: PAGE_ICONS, hasProviders, needsModel, homeGroups,
          homeStatus: key => groupStatus(key),
          onHomeOpen: item => (item.page === 'dsh' ? goUser('dsh', item.id) : goUser(item.page)),
          onNavigate: goUser,
          narrow: narrowNav,
          keyMissing,
        }) : null,
        atHome ? null : depth > 0 || section ? settingsRoutePage(opened, env) : partPage(shown)))
  }

  return h(Fragment, null,
      h('div', { className: 'bt-settings-rail' },
        h('nav', { ref: nav.box, className: 'bt-settings-nav', 'aria-label': t('Settings pages') },
          h('span', { ref: nav.thumb, className: 'bt-thumb', 'aria-hidden': true }),
          railGroups.map((items, index) => h(Fragment, { key: items[0].key },
            index > 0 ? h('span', { className: 'bt-settings-gap', 'aria-hidden': true }) : null,
            items.map(({ key, group, engine }) => (group ? groupButton(group) : engine ? h('button', {
              key, type: 'button', className: 'bt-settings-item', 'aria-current': section ? 'page' : undefined,
              onClick: () => goUser('dsh', extra[0].id),
            },
            h('span', { className: 'bt-settings-icon', 'aria-hidden': true }, singleExtra ? dshIcon(singleExtra, 16, Boolean(section)) : h(IconSettingsOutlineMedium, { size: 16 })),
            h('span', { className: 'bt-settings-label' }, singleExtra ? singleExtra.label : t('Engine'))) : null)))))),
      h('div', { ref: mainRef, className: 'bt-settings-main' },
        h('div', { className: 'bt-settings-head', 'data-parts': tabbed ? '' : undefined },
          back ? h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': back, title: back, onClick: goBack }, h(ChevronLeftIcon)) : null,
          h('h2', { key: bot?.id ?? (creatingBot ? 'new' : null) ?? room?.id ?? (section ? (extra.length > 1 ? 'engine' : section.id) : null) ?? providerRoute ?? connectorRoute ?? (enginePlugins ? 'dsh' : activeGroup.id) }, bot?.name ?? room?.name ?? label),
          h('div', { className: 'bt-settings-head-end' },
            typeof dsh?.renderSlot === 'function' && shown === 'general' ? h('div', { className: 'bt-settings-actions' }, dsh.renderSlot('settings.action', {})) : null,
            showSectionGuide ? h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm bt-with-icon bt-tour-trigger',
              'aria-label': t('Guide'),
              title: t('Guide'),
              onClick: () => startTour(guideKey),
            }, h(CompassIcon), h('span', { className: 'bt-tour-trigger-label' }, t('Guide'))) : null)),
        tabbed ? h('div', { className: 'bt-settings-anchors-wrap' },
          h('div', {
            ref: anchors.box,
            role: 'tablist',
            className: 'bt-settings-anchors',
            'aria-label': section ? t('Engine') : t(activeGroup.label),
            onKeyDown: onAnchorKeyDown,
          },
            h('span', { ref: anchors.thumb, className: 'bt-thumb', 'aria-hidden': true }),
            tabItems.map((item) => {
              const tabIcon = item.sectionRow ? dshIcon(item.sectionRow, 14, activePart === item.key, null) : null
              return h('button', {
                key: item.key,
                ref: (el) => {
                  if (el) tabRefs.current.set(item.key, el)
                  else tabRefs.current.delete(item.key)
                },
                id: `bt-anchor-${item.key}`,
                type: 'button',
                role: 'tab',
                tabIndex: activePart === item.key ? 0 : -1,
                className: 'bt-anchor',
                'aria-selected': activePart === item.key,
                'aria-controls': activePart === item.key ? `bt-tabpanel-${item.key}` : undefined,
                onClick: () => goPart(item),
              }, tabIcon ? h('span', { className: 'bt-anchor-icon', 'aria-hidden': true }, tabIcon) : null, item.label, beta(item.key))
            }))) : null,
        body(),
        usageOpened ? h('div', { key: 'usage', ref: usageRef, className: 'bt-settings-scroll bt-settings-usage', 'data-off': shown === 'usage' ? undefined : '', 'aria-hidden': shown === 'usage' ? undefined : true },
          shown === 'usage' ? errorLine : null,
          h(PageBoundary, { reset: shown }, h(UsagePage, { roster, actions, focusId: usageFocus, active: shown === 'usage' }))) : null),
      searchSpot && !tour && !leaving ? h('div', {
        className: 'bt-tour-spot bt-search-spot',
        'data-shape': searchSpot.shape || undefined,
        'data-leaving': searchSpot.leaving ? '' : undefined,
        'aria-hidden': true,
        style: { left: searchSpot.left, top: searchSpot.top, width: searchSpot.width, height: searchSpot.height },
      }) : null,
      leaving ? null : h(SettingsTour, {
        tour,
        currentPage: shown,
        mountedPages,
        dialogRef,
        hasProviders,
        hasVoice,
        onNavigate: goForTour,
        onScrollTarget: takeOver,
        onDismiss: dismissTour,
      }))
}
