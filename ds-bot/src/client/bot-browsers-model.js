// Pure browser address & SSRF metadata blocklist helpers shared by bot-browsers.js
// and the desktop lazy wrapper (single source of truth, zero UI/DOM imports).

export const SEARCH_URL = 'https://www.bing.com/search?q='

// Local and LAN pages open; cloud metadata services do not, since on a cloud machine they
// hand out account credentials. The Desktop shell already refuses its own host port.
const META_V4 = '169\\.254\\.\\d+\\.\\d+|168\\.63\\.129\\.16|100\\.100\\.100\\.200'
export const METADATA_HOST = new RegExp(`^(${META_V4}|\\[(?:fd00:ec2::254|(?:64:ff9b(?:::|:1(?::[\\da-f]{1,4}){0,3}::?(?:[\\da-f]{1,4}:)?)|::(?:ffff:(?:0:)?)?)(?:a9fe:[\\da-f]{1,4}|a83f:8110|6464:64c8|${META_V4}))\\]|metadata\\.google\\.internal\\.*)$`, 'i')

export const blockedAddress = url => URL.canParse(url) && METADATA_HOST.test(new URL(url).hostname.replace(/\.+$/, ''))

/**
 * An address-bar entry as a URL: an explicit http(s) URL, a host (local and private
 * addresses over http), or else a web search.
 * @returns {string|null} null for a refused scheme.
 */
export function browserAddress(input) {
  const text = String(input ?? '').trim()
  if (text === '') return null
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) return /^https?:\/\//i.test(text) && URL.canParse(text) ? new URL(text).href : null
  if (/^(about|javascript|data|file|blob|chrome|devtools|view-source):/i.test(text)) return null
  const host = text.split(/[/?#]/)[0]
  const local = /^(localhost|127(\.\d+){3}|10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|\[[\da-f:]+\])(:\d+)?$/i.test(host)
  const looksLikeHost = !/\s/.test(text) && (local || /^[^\s.]+(\.[^\s.]+)+(:\d+)?$/.test(host))
  if (looksLikeHost && URL.canParse(`http://${text}`)) return new URL(`${local ? 'http' : 'https'}://${text}`).href
  return `${SEARCH_URL}${encodeURIComponent(text)}`
}
