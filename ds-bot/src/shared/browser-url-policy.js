export function isMetadataHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/, '')
  const mapped = host.match(/^(?:(?:0+:){5}|::)ffff:(?:(\d+)\.(\d+)\.(\d+)\.(\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/)
  const ipv4Host = mapped && mapped[1] !== undefined ? `${mapped[1]}.${mapped[2]}.${mapped[3]}.${mapped[4]}`
    : mapped ? [parseInt(mapped[5], 16) >> 8, parseInt(mapped[5], 16) & 0xff, parseInt(mapped[6], 16) >> 8, parseInt(mapped[6], 16) & 0xff].join('.')
    : host
  return /^169\.254\.\d+\.\d+$/.test(ipv4Host)
    || ipv4Host === '168.63.129.16'
    || ipv4Host === '100.100.100.200'
    || /^fe[89ab][0-9a-f]:/.test(host)
    || host === 'fd00:ec2::254'
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
}

export const blockedAddress = url => URL.canParse(url) && isMetadataHost(new URL(url).hostname)

const SEARCH_URL = 'https://www.bing.com/search?q='

/** Normalize an address-bar entry as a URL, or return null for a refused scheme. */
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
