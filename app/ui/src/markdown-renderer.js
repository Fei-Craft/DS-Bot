import { Fragment } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { toJsxRuntime } from 'hast-util-to-jsx-runtime'
import { urlAttributes } from 'html-url-attributes'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'
import { VFile } from 'vfile'
import { remarkCjkAutolink } from './cjk-autolink.js'
import { remarkFileReferences } from './file-references.js'
import { remarkCjkFriendlyStrong } from './cjk-friendly-strong.js'
import { remarkGuardCurrencyMath } from './math-render.js'

const REMARK_GFM = [remarkGfm, { singleTilde: false }]
const FAST_BASE_PLUGINS = [REMARK_GFM, remarkCjkAutolink, remarkCjkFriendlyStrong]
const FAST_LINKED_PLUGINS = [REMARK_GFM, remarkCjkAutolink, remarkCjkFriendlyStrong, remarkFileReferences]
const BASE_PLUGINS = [REMARK_GFM, remarkCjkAutolink, remarkCjkFriendlyStrong, remarkMath, remarkGuardCurrencyMath]
const LINKED_PLUGINS = [REMARK_GFM, remarkCjkAutolink, remarkCjkFriendlyStrong, remarkMath, remarkGuardCurrencyMath, remarkFileReferences]

// Pre-frozen singleton unified() processors + bounded HAST LRU cache.
// `react-markdown` rebuilds unified().use(remarkParse)...use(remarkRehype) on every single
// component render; reusing frozen processors + caching settled HAST trees cuts Markdown CPU
// by 3-5x on cold boot and chat switches with identical JSX output.
const REMARK_REHYPE_OPTS = { allowDangerousHtml: true }
const processorByPlugins = new WeakMap()
const pluginKeyByRef = new Map([
  [FAST_BASE_PLUGINS, 'fb'],
  [FAST_LINKED_PLUGINS, 'fl'],
  [BASE_PLUGINS, 'b'],
  [LINKED_PLUGINS, 'l'],
])
const urlTransformKeyByRef = new WeakMap()
let nextUrlTransformId = 0
const MAX_HAST_CACHE = 1024
const MAX_HAST_CACHE_CHARS = 4_000_000
const MAX_CACHED_MD_LEN = 12_000
const hastCache = new Map()
let hastCacheChars = 0

function getMarkdownProcessor(remarkPlugins) {
  let proc = processorByPlugins.get(remarkPlugins)
  if (proc === undefined) {
    proc = unified()
      .use(remarkParse)
      .use(remarkPlugins)
      .use(remarkRehype, REMARK_REHYPE_OPTS)
      .freeze()
    processorByPlugins.set(remarkPlugins, proc)
  }
  return proc
}

const defaultUrlTransform = value => value

function getUrlTransformKey(fn) {
  const target = typeof fn === 'function' ? fn : defaultUrlTransform
  let key = urlTransformKeyByRef.get(target)
  if (key === undefined) {
    key = `u${nextUrlTransformId += 1}`
    urlTransformKeyByRef.set(target, key)
  }
  return key
}

function sanitizeHast(tree, urlTransform) {
  visit(tree, (node, index, parent) => {
    if (node.type === 'raw' && parent && typeof index === 'number') {
      parent.children[index] = { type: 'text', value: node.value }
      return index
    }
    if (node.type === 'element' && node.properties) {
      for (const key in node.properties) {
        if (!Object.hasOwn(urlAttributes, key)) continue
        const test = urlAttributes[key]
        if (test === null || test.includes(node.tagName)) {
          node.properties[key] = urlTransform(String(node.properties[key] || ''), key, node)
        }
      }
    }
    return undefined
  })
  return tree
}

function renderMarkdownHast(source, { remarkPlugins, components, urlTransform, cacheable = true }) {
  const text = typeof source === 'string' ? source : ''
  const transform = typeof urlTransform === 'function' ? urlTransform : defaultUrlTransform
  const useCache = cacheable && text.length <= MAX_CACHED_MD_LEN
  const pKey = pluginKeyByRef.get(remarkPlugins) ?? 'x'
  const cacheKey = useCache ? `${pKey}\0${getUrlTransformKey(transform)}\0${text}` : ''
  let tree
  if (useCache && hastCache.has(cacheKey)) {
    const hit = hastCache.get(cacheKey)
    tree = hit.tree
    hastCache.delete(cacheKey)
    hastCache.set(cacheKey, hit)
  } else {
    const proc = getMarkdownProcessor(remarkPlugins)
    const file = new VFile(text)
    tree = sanitizeHast(proc.runSync(proc.parse(file), file), transform)
    if (useCache) {
      hastCache.set(cacheKey, { tree, chars: text.length })
      hastCacheChars += text.length
      while (hastCache.size > MAX_HAST_CACHE || hastCacheChars > MAX_HAST_CACHE_CHARS) {
        const oldest = hastCache.keys().next().value
        if (oldest === undefined) break
        hastCacheChars -= hastCache.get(oldest).chars
        hastCache.delete(oldest)
      }
    }
  }
  return toJsxRuntime(tree, {
    Fragment,
    components,
    ignoreInvalidStyle: true,
    jsx,
    jsxs,
    passKeys: true,
    passNode: true,
  })
}

export function FastMarkdown({ hasMath, linkFiles, components, urlTransform, cacheable = true, children }) {
  const remarkPlugins = hasMath ? (linkFiles ? LINKED_PLUGINS : BASE_PLUGINS) : (linkFiles ? FAST_LINKED_PLUGINS : FAST_BASE_PLUGINS)
  return renderMarkdownHast(children, { remarkPlugins, components, urlTransform, cacheable })
}
