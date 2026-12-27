// Host-side Trusted LAN Direct manager and privacy-preserving mDNS / DNS-SD responder.
//
// Binds one DirectHostLink strictly to each eligible RFC 1918 private LAN IPv4 interface
// (never 0.0.0.0, ::, loopback, link-local, CGNAT/Tailscale, or public IPs) and never
// modifies OS firewall rules. mDNS advertisements carry only an opaque truncated hash tag
// (`dsbot-<16hex>`) plus port and bound private IPv4 — never keys, pairing codes, tokens,
// or computer hostnames.
import dgram from 'node:dgram'
import { networkInterfaces as nodeNetworkInterfaces } from 'node:os'
import {
  DEFAULT_LAN_DIRECT_PORT,
  DirectHostLink,
  LAN_MDNS_SERVICE_DOMAIN,
  ipv4Cidr,
  isPrivateLanIpv4,
  isSamePrivateSubnet,
  lanDiscoveryTag,
  netmaskToPrefixLength,
  parseIpv4,
} from '../../link.js'

export { DEFAULT_LAN_DIRECT_PORT }

const MDNS_ADDR = '224.0.0.251'
const MDNS_PORT = 5353
const SERVICES_META_QUERY = '_services._dns-sd._udp.local'
const MDNS_TTL_SECONDS = 120
const MAX_LAN_INTERFACES = 8
const DEFAULT_REFRESH_INTERVAL_MS = 10_000

const DNS_TYPE_A = 1
const DNS_TYPE_PTR = 12
const DNS_TYPE_TXT = 16
const DNS_TYPE_SRV = 33
const DNS_TYPE_ANY = 255
const DNS_CLASS_IN = 1
const DNS_CLASS_CACHE_FLUSH = 0x8001

// Exclude loopback, VPN/mesh tunnels, container bridges, and hypervisor host-only adapters
// so private LAN listeners target real local-network interfaces rather than internal bridges.
const EXCLUDED_LAN_IFACE_RE = /^(?:lo\d*|tailscale\d*|Tailscale(?: Tunnel)?|utun\d*|tun\d*|tap\d*|wg\d*|docker\d*|veth[\w-]*|br-[0-9a-f]+|virbr\d*|cni\d*|flannel\.\d+|kube-.*|vEthernet \(WSL.*\)|vEthernet \(Default Switch\)|VMware Network Adapter.*|VirtualBox Host-Only.*)$/i
const PREFERRED_LAN_IFACE_RE = /^(?:en\d+|eth\d+|wlan\d+|wl[\w]+|wi-?fi|ethernet|local area connection)/i

function parsePrefixFromEntry(entry) {
  if (typeof entry.cidr === 'string') {
    const slash = entry.cidr.lastIndexOf('/')
    if (slash > 0) {
      const prefix = Number(entry.cidr.slice(slash + 1))
      if (Number.isInteger(prefix) && ipv4Cidr(entry.address, prefix) !== null) return prefix
    }
  }
  if (typeof entry.netmask === 'string') {
    const prefix = netmaskToPrefixLength(entry.netmask)
    if (prefix !== null && ipv4Cidr(entry.address, prefix) !== null) return prefix
  }
  return null
}

/**
 * Lists eligible non-internal RFC 1918 private IPv4 LAN interfaces on this computer.
 * Excludes public IPs, wildcard, loopback, link-local, CGNAT/Tailscale, IPv6, and
 * virtual/tunnel/container interfaces.
 */
export function listPrivateLanInterfaces(networkInterfacesFn = nodeNetworkInterfaces) {
  let ifaces
  try {
    ifaces = networkInterfacesFn()
  } catch {
    return []
  }
  const seenHosts = new Set()
  const found = []
  for (const [name, list] of Object.entries(ifaces ?? {})) {
    if (!Array.isArray(list) || EXCLUDED_LAN_IFACE_RE.test(name)) continue
    for (const entry of list) {
      if (!entry || entry.internal) continue
      const family = typeof entry.family === 'number' ? entry.family : (entry.family === 'IPv4' ? 4 : 6)
      if (family !== 4 || typeof entry.address !== 'string') continue
      if (!isPrivateLanIpv4(entry.address) || seenHosts.has(entry.address)) continue
      const prefixLength = parsePrefixFromEntry(entry)
      if (prefixLength === null) continue
      const cidr = ipv4Cidr(entry.address, prefixLength)
      if (cidr === null) continue
      seenHosts.add(entry.address)
      found.push({
        name,
        host: entry.address,
        prefixLength,
        cidr,
        preferred: PREFERRED_LAN_IFACE_RE.test(name),
      })
    }
  }
  found.sort((a, b) => {
    if (a.preferred !== b.preferred) return a.preferred ? -1 : 1
    if (a.name !== b.name) return a.name.localeCompare(b.name)
    return a.host.localeCompare(b.host)
  })
  return found.slice(0, MAX_LAN_INTERFACES).map(({ name, host, prefixLength, cidr }) => ({
    name,
    host,
    prefixLength,
    cidr,
  }))
}

export function encodeDnsName(name) {
  const clean = String(name).replace(/\.+$/, '')
  if (clean === '') return Buffer.from([0])
  const labels = clean.split('.')
  const chunks = []
  for (const label of labels) {
    const bytes = Buffer.from(label, 'utf8')
    if (bytes.length === 0 || bytes.length > 63) throw new Error(`Invalid DNS label: ${label}`)
    chunks.push(Buffer.from([bytes.length]), bytes)
  }
  chunks.push(Buffer.from([0]))
  return Buffer.concat(chunks)
}

export function decodeDnsName(buf, startOffset) {
  const labels = []
  let offset = startOffset
  let endOffset = -1
  let jumps = 0
  while (offset < buf.length) {
    const len = buf[offset]
    if (len === 0) {
      if (endOffset === -1) endOffset = offset + 1
      return { name: labels.join('.').toLowerCase(), nextOffset: endOffset }
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length || jumps >= 16) return null
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1]
      if (ptr >= buf.length) return null
      if (endOffset === -1) endOffset = offset + 2
      offset = ptr
      jumps += 1
      continue
    }
    if ((len & 0xc0) !== 0 || offset + 1 + len > buf.length) return null
    labels.push(buf.subarray(offset + 1, offset + 1 + len).toString('utf8'))
    offset += 1 + len
  }
  return null
}

export function parseMdnsQuery(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null
  const txId = buf.readUInt16BE(0)
  const flags = buf.readUInt16BE(2)
  // QR must be 0 (query) and opcode must be 0 (standard query).
  if ((flags & 0xf800) !== 0) return null
  const qdCount = buf.readUInt16BE(4)
  if (qdCount === 0 || qdCount > 32) return null
  const questions = []
  let offset = 12
  for (let i = 0; i < qdCount; i += 1) {
    const decoded = decodeDnsName(buf, offset)
    if (decoded === null || decoded.nextOffset + 4 > buf.length) return null
    offset = decoded.nextOffset
    const qtype = buf.readUInt16BE(offset)
    const rawClass = buf.readUInt16BE(offset + 2)
    offset += 4
    questions.push({
      name: decoded.name,
      qtype,
      qclass: rawClass & 0x7fff,
      unicastResponse: (rawClass & 0x8000) !== 0,
    })
  }
  return { txId, questions }
}

function encodeDnsRecord(name, type, cls, ttl, rdata) {
  const nameBuf = encodeDnsName(name)
  const meta = Buffer.alloc(10)
  meta.writeUInt16BE(type, 0)
  meta.writeUInt16BE(cls, 2)
  meta.writeUInt32BE(ttl, 4)
  meta.writeUInt16BE(rdata.length, 8)
  return Buffer.concat([nameBuf, meta, rdata])
}

function encodeTxtRdata(entries) {
  const chunks = []
  for (const entry of entries) {
    const bytes = Buffer.from(entry, 'utf8')
    if (bytes.length > 255) throw new Error('TXT entry too long')
    chunks.push(Buffer.from([bytes.length]), bytes)
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : Buffer.from([0])
}

function encodeSrvRdata(port, targetHost) {
  const header = Buffer.alloc(6)
  header.writeUInt16BE(0, 0) // priority
  header.writeUInt16BE(0, 2) // weight
  header.writeUInt16BE(port, 4)
  return Buffer.concat([header, encodeDnsName(targetHost)])
}

function encodeARdata(ip) {
  const parsed = parseIpv4(ip)
  if (parsed === null) throw new Error(`Invalid IPv4 address: ${ip}`)
  const out = Buffer.alloc(4)
  out.writeUInt32BE(parsed, 0)
  return out
}

export function buildMdnsServiceRecord(tag, host, port, suffix = '') {
  const instanceLabel = suffix ? `dsbot-${tag}-${suffix}` : `dsbot-${tag}`
  return {
    tag,
    host,
    port,
    instanceLabel,
    instanceFqdn: `${instanceLabel}.${LAN_MDNS_SERVICE_DOMAIN}`,
    targetHost: `${instanceLabel}.local`,
  }
}

export function buildMdnsResponse(record, { ttl = MDNS_TTL_SECONDS, txId = 0, includeMeta = false } = {}) {
  const answers = []
  if (includeMeta) {
    answers.push(encodeDnsRecord(SERVICES_META_QUERY, DNS_TYPE_PTR, DNS_CLASS_IN, ttl, encodeDnsName(LAN_MDNS_SERVICE_DOMAIN)))
  }
  answers.push(encodeDnsRecord(LAN_MDNS_SERVICE_DOMAIN, DNS_TYPE_PTR, DNS_CLASS_IN, ttl, encodeDnsName(record.instanceFqdn)))
  answers.push(encodeDnsRecord(record.instanceFqdn, DNS_TYPE_SRV, DNS_CLASS_CACHE_FLUSH, ttl, encodeSrvRdata(record.port, record.targetHost)))
  answers.push(encodeDnsRecord(record.instanceFqdn, DNS_TYPE_TXT, DNS_CLASS_CACHE_FLUSH, ttl, encodeTxtRdata(['v=1', `h=${record.tag}`])))
  answers.push(encodeDnsRecord(record.targetHost, DNS_TYPE_A, DNS_CLASS_CACHE_FLUSH, ttl, encodeARdata(record.host)))
  const header = Buffer.alloc(12)
  header.writeUInt16BE(txId, 0)
  header.writeUInt16BE(0x8400, 2) // QR=1, AA=1
  header.writeUInt16BE(0, 4) // QDCOUNT
  header.writeUInt16BE(answers.length, 6) // ANCOUNT
  header.writeUInt16BE(0, 8) // NSCOUNT
  header.writeUInt16BE(0, 10) // ARCOUNT
  return Buffer.concat([header, ...answers])
}

/**
 * Pure-Node RFC 6762 / 6763 mDNS responder scoped strictly to bound private LAN interfaces.
 * Announces opaque `dsbot-<tag>._dsbot-link._tcp.local` records without leaking computer
 * hostnames, keys, pairing codes, or tokens, and sends TTL=0 goodbye packets on teardown.
 */
export class LanMdnsResponder {
  #tag
  #port
  #createSocketFn
  #warn
  #socket = null
  #bound = false
  #stopped = false
  #records = new Map() // host -> { record, prefixLength, cidr }
  #joined = new Set()
  #timers = new Set()

  constructor({ hostKey, port = MDNS_PORT, createSocketFn, warn } = {}) {
    this.#tag = lanDiscoveryTag(hostKey)
    this.#port = port
    this.#createSocketFn = createSocketFn ?? (() => dgram.createSocket({ type: 'udp4', reuseAddr: true }))
    this.#warn = warn
  }

  get tag() { return this.#tag }

  async start() {
    if (this.#socket !== null || this.#stopped) return
    const socket = this.#createSocketFn()
    this.#socket = socket
    socket.on('error', (error) => {
      this.#warn?.('ds-bot: LAN mDNS socket error: %s', error?.message ?? String(error))
    })
    socket.on('message', (msg, rinfo) => this.#onMessage(msg, rinfo))
    try {
      await new Promise((resolve, reject) => {
        const cleanup = () => {
          socket.off('error', onError)
          socket.off('listening', onListening)
        }
        const onError = (err) => { cleanup(); reject(err) }
        const onListening = () => { cleanup(); resolve() }
        socket.once('error', onError)
        socket.once('listening', onListening)
        socket.bind(this.#port)
      })
      if (this.#stopped || this.#socket !== socket) {
        try { socket.close() } catch {}
        return
      }
      this.#bound = true
      try { socket.setMulticastTTL?.(255) } catch {}
      try { socket.setMulticastLoopback?.(true) } catch {}
      socket.unref?.()
    } catch (error) {
      this.#warn?.('ds-bot: LAN mDNS responder unavailable: %s', error?.message ?? String(error))
      if (this.#socket === socket) this.#socket = null
      this.#bound = false
      try { socket.close() } catch {}
    }
  }

  update(entries) {
    if (this.#stopped) return
    const nextByHost = new Map()
    const multi = entries.length > 1
    entries.forEach((entry, idx) => {
      if (!isPrivateLanIpv4(entry.host)) return
      const suffix = multi ? String(idx + 1) : ''
      nextByHost.set(entry.host, {
        record: buildMdnsServiceRecord(this.#tag, entry.host, entry.port, suffix),
        prefixLength: entry.prefixLength,
        cidr: entry.cidr,
      })
    })

    // Send TTL=0 goodbye for vanished or changed records before dropping membership.
    for (const [host, prev] of this.#records.entries()) {
      const next = nextByHost.get(host)
      if (next === undefined || next.record.port !== prev.record.port || next.record.instanceLabel !== prev.record.instanceLabel) {
        this.#sendMulticast(prev.record, { ttl: 0 })
      }
      if (next === undefined && this.#joined.has(host)) {
        try { this.#socket?.dropMembership?.(MDNS_ADDR, host) } catch {}
        this.#joined.delete(host)
      }
    }

    const addedOrChanged = []
    for (const [host, next] of nextByHost.entries()) {
      const prev = this.#records.get(host)
      if (this.#bound && !this.#joined.has(host)) {
        try {
          this.#socket?.addMembership?.(MDNS_ADDR, host)
          this.#joined.add(host)
        } catch {
          /* interface may not support multicast */
        }
      }
      if (prev === undefined || prev.record.port !== next.record.port || prev.record.instanceLabel !== next.record.instanceLabel) {
        addedOrChanged.push(next.record)
      }
    }
    this.#records = nextByHost

    for (const record of addedOrChanged) {
      this.#sendMulticast(record, { ttl: MDNS_TTL_SECONDS })
      const timer = setTimeout(() => {
        this.#timers.delete(timer)
        if (!this.#stopped && this.#records.get(record.host)?.record === record) {
          this.#sendMulticast(record, { ttl: MDNS_TTL_SECONDS })
        }
      }, 1_000)
      timer.unref?.()
      this.#timers.add(timer)
    }
  }

  async stop() {
    if (this.#stopped) return
    this.#stopped = true
    for (const timer of this.#timers) clearTimeout(timer)
    this.#timers.clear()
    for (const { record } of this.#records.values()) {
      this.#sendMulticast(record, { ttl: 0 })
    }
    const socket = this.#socket
    this.#socket = null
    this.#bound = false
    for (const host of this.#joined) {
      try { socket?.dropMembership?.(MDNS_ADDR, host) } catch {}
    }
    this.#joined.clear()
    this.#records.clear()
    if (socket !== null) {
      await new Promise((resolve) => {
        try { socket.close(() => resolve()) } catch { resolve() }
      })
    }
  }

  #sendMulticast(record, { ttl, txId = 0, includeMeta = false }) {
    if (!this.#bound || this.#socket === null) return
    const packet = buildMdnsResponse(record, { ttl, txId, includeMeta })
    try { this.#socket.setMulticastInterface?.(record.host) } catch {}
    try { this.#socket.send(packet, this.#port, MDNS_ADDR) } catch {}
  }

  #onMessage(msg, rinfo) {
    if (!this.#bound || this.#stopped || this.#records.size === 0) return
    if (!rinfo || typeof rinfo.address !== 'string' || !isPrivateLanIpv4(rinfo.address)) return
    const query = parseMdnsQuery(msg)
    if (query === null) return

    // Scope responses strictly to interfaces whose private subnet contains the querier,
    // supporting dual-homed hosts (e.g. Ethernet + Wi-Fi on the same subnet).
    const matchedEntries = []
    for (const entry of this.#records.values()) {
      if (isSamePrivateSubnet(rinfo.address, [{ ip: entry.record.host, prefixLength: entry.prefixLength }])) {
        matchedEntries.push(entry)
      }
    }
    if (matchedEntries.length === 0) return

    const serviceLower = LAN_MDNS_SERVICE_DOMAIN.toLowerCase()
    for (const { record } of matchedEntries) {
      const instanceLower = record.instanceFqdn.toLowerCase()
      const targetLower = record.targetHost.toLowerCase()
      let shouldReply = false
      let includeMeta = false
      let preferUnicast = rinfo.port !== this.#port
      for (const q of query.questions) {
        if (q.qclass !== DNS_CLASS_IN && q.qclass !== DNS_TYPE_ANY) continue
        if (q.name === SERVICES_META_QUERY && (q.qtype === DNS_TYPE_PTR || q.qtype === DNS_TYPE_ANY)) {
          shouldReply = true
          includeMeta = true
          if (q.unicastResponse) preferUnicast = true
        } else if (
          (q.name === serviceLower && (q.qtype === DNS_TYPE_PTR || q.qtype === DNS_TYPE_ANY))
          || (q.name === instanceLower && (q.qtype === DNS_TYPE_SRV || q.qtype === DNS_TYPE_TXT || q.qtype === DNS_TYPE_ANY))
          || (q.name === targetLower && (q.qtype === DNS_TYPE_A || q.qtype === DNS_TYPE_ANY))
        ) {
          shouldReply = true
          if (q.unicastResponse) preferUnicast = true
        }
      }
      if (!shouldReply) continue

      const txId = preferUnicast ? query.txId : 0
      if (preferUnicast) {
        const packet = buildMdnsResponse(record, { ttl: MDNS_TTL_SECONDS, txId, includeMeta })
        try { this.#socket?.send(packet, rinfo.port, rinfo.address) } catch {}
      } else {
        this.#sendMulticast(record, { ttl: MDNS_TTL_SECONDS, txId: 0, includeMeta })
      }
    }
  }
}

/**
 * Coordinates one DirectHostLink per active private LAN IPv4 interface plus the optional
 * local mDNS responder. Runs alongside the single Relay HostLink when Trusted LAN Direct
 * is explicitly enabled on the computer.
 */
export class LanDirectManager {
  #options
  #listeners = new Map() // host -> { host, prefixLength, cidr, link, port }
  #mdns = null
  #refreshTimer = null
  #running = false
  #gen = 0
  #tail = Promise.resolve()
  #status = 'off'
  #error = undefined
  #lastSignature = ''

  constructor(options) {
    this.#options = options
  }

  get status() { return this.#status }
  get error() { return this.#error }

  activeLinks() {
    return [...this.#listeners.values()].map(entry => entry.link)
  }

  candidates() {
    return [...this.#listeners.values()]
      .filter(entry => entry.link.status === 'online' && entry.port > 0)
      .map(entry => ({ host: entry.host, port: entry.port, cidr: entry.cidr }))
  }

  connectedDevices() {
    const ids = new Set()
    for (const entry of this.#listeners.values()) {
      for (const id of entry.link.connectedDevices()) ids.add(id)
    }
    return [...ids]
  }

  disconnect(deviceId, code) {
    for (const entry of this.#listeners.values()) {
      entry.link.disconnect(deviceId, code)
    }
  }

  disconnectExcept(deviceId, keepLink, code) {
    for (const entry of this.#listeners.values()) {
      if (entry.link !== keepLink) entry.link.disconnect(deviceId, code)
    }
  }

  start() {
    if (this.#running) return
    this.#running = true
    const myGen = ++this.#gen
    this.#status = 'connecting'
    this.#error = undefined
    const intervalMs = this.#options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS
    if (Number.isFinite(intervalMs) && intervalMs > 0) {
      this.#refreshTimer = setInterval(() => {
        if (this.#running && myGen === this.#gen) void this.refresh()
      }, intervalMs)
      this.#refreshTimer.unref?.()
    }
    void this.refresh()
  }

  refresh() {
    const myGen = this.#gen
    const job = this.#tail.then(() => this.#reconcile(myGen))
    this.#tail = job.then(() => undefined, () => undefined)
    return job
  }

  stop() {
    this.#running = false
    this.#gen += 1
    if (this.#refreshTimer !== null) {
      clearInterval(this.#refreshTimer)
      this.#refreshTimer = null
    }
    const job = this.#tail.then(async () => {
      const mdns = this.#mdns
      this.#mdns = null
      const entries = [...this.#listeners.values()]
      this.#listeners.clear()
      this.#status = 'off'
      this.#error = undefined
      this.#lastSignature = ''
      await Promise.all([
        mdns?.stop().catch(() => {}),
        ...entries.map(entry => entry.link.stop().catch(() => {})),
      ])
    })
    this.#tail = job.then(() => undefined, () => undefined)
    return job
  }

  async #startListener(iface, myGen) {
    const configuredPort = this.#options.port ?? DEFAULT_LAN_DIRECT_PORT
    const portExplicit = this.#options.portExplicit === true
    const createLink = this.#options.createDirectLinkFn ?? (opts => new DirectHostLink(opts))

    const tryBind = async (port) => {
      let direct = null
      direct = createLink({
        host: iface.host,
        port,
        identity: this.#options.identity,
        name: this.#options.name,
        admits: this.#options.admits,
        authorize: this.#options.authorize,
        handle: this.#options.handle,
        onReadyCount: () => {
          if (myGen !== this.#gen) return
          this.#options.onReadyCount?.()
        },
        onDeviceReady: (deviceId) => {
          if (myGen !== this.#gen) return
          this.#options.onDeviceReady?.(deviceId, direct)
        },
        onStatus: () => {
          if (myGen !== this.#gen) return
          if (this.#listeners.get(iface.host)?.link !== direct) return
          this.#options.onChange?.()
        },
      })
      direct.start()
      await direct.waitOnline(5_000)
      return direct
    }

    let direct
    try {
      direct = await tryBind(configuredPort)
    } catch (error) {
      // Fall back to an OS-assigned ephemeral port only when using the default port
      // without an explicit user override and another local process already holds it.
      if (!portExplicit && configuredPort !== 0 && /EADDRINUSE/i.test(String(error?.message ?? ''))) {
        direct = await tryBind(0)
      } else {
        throw error
      }
    }
    if (!this.#running || myGen !== this.#gen) {
      await direct.stop().catch(() => {})
      return null
    }
    const boundPort = direct.listeningPort ?? configuredPort
    return {
      host: iface.host,
      prefixLength: iface.prefixLength,
      cidr: iface.cidr,
      link: direct,
      port: boundPort,
    }
  }

  async #reconcile(myGen) {
    if (!this.#running || myGen !== this.#gen) return
    const ifaces = listPrivateLanInterfaces(this.#options.networkInterfacesFn)
    const wantedByHost = new Map(ifaces.map(iface => [iface.host, iface]))

    // Immediately tear down listeners whose private LAN interface disappeared or changed subnet.
    const toStop = []
    for (const [host, existing] of this.#listeners.entries()) {
      const next = wantedByHost.get(host)
      if (next === undefined || next.prefixLength !== existing.prefixLength || existing.link.status !== 'online') {
        this.#listeners.delete(host)
        toStop.push(existing.link)
      }
    }
    if (toStop.length > 0) {
      await Promise.all(toStop.map(item => item.stop().catch(() => {})))
    }
    if (!this.#running || myGen !== this.#gen) return

    let lastBindError
    for (const iface of ifaces) {
      if (this.#listeners.has(iface.host)) continue
      try {
        const started = await this.#startListener(iface, myGen)
        if (!this.#running || myGen !== this.#gen) {
          if (started !== null) await started.link.stop().catch(() => {})
          return
        }
        if (started !== null) this.#listeners.set(iface.host, started)
      } catch (error) {
        lastBindError = error?.message ?? String(error)
      }
    }
    if (!this.#running || myGen !== this.#gen) return

    const onlineEntries = [...this.#listeners.values()].filter(entry => entry.link.status === 'online')
    if (onlineEntries.length > 0) {
      this.#status = 'online'
      this.#error = undefined
    } else if (ifaces.length === 0) {
      this.#status = 'offline'
      this.#error = 'No private LAN network interface found'
    } else {
      this.#status = 'offline'
      this.#error = lastBindError ?? 'Could not bind a private LAN interface'
    }

    if (this.#options.mdnsEnabled !== false) {
      if (onlineEntries.length > 0) {
        if (this.#mdns === null) {
          this.#mdns = new LanMdnsResponder({
            hostKey: this.#options.identity.publicKey,
            ...(this.#options.mdnsPort !== undefined ? { port: this.#options.mdnsPort } : {}),
            ...(this.#options.createMdnsSocketFn ? { createSocketFn: this.#options.createMdnsSocketFn } : {}),
            warn: this.#options.warn,
          })
          await this.#mdns.start()
          if (!this.#running || myGen !== this.#gen) {
            await this.#mdns?.stop().catch(() => {})
            this.#mdns = null
            return
          }
        }
        this.#mdns.update(onlineEntries.map(entry => ({
          host: entry.host,
          port: entry.port,
          prefixLength: entry.prefixLength,
          cidr: entry.cidr,
        })))
      } else if (this.#mdns !== null) {
        await this.#mdns.stop().catch(() => {})
        this.#mdns = null
      }
    }

    const signature = JSON.stringify({
      status: this.#status,
      error: this.#error ?? '',
      candidates: this.candidates(),
    })
    if (signature !== this.#lastSignature) {
      this.#lastSignature = signature
      this.#options.onChange?.()
    }
  }
}
