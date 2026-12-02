import { createElement as h, useRef, useState } from 'react'
import { ArrowUpIcon, PlusIcon } from './icons.js'
import { isImeComposing, sendsOnEnter, submitModeForKey } from './enter-key.js'
import { useEscape } from './overlay-hooks.js'
import { base64Of } from './speech.js'
import { t } from './i18n.js'

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
const FILE_LIMIT = 16 * 1024 * 1024
const BATCH_LIMIT = 64 * 1024 * 1024
const sizeError = limit => new Error(t('File too large (max {size})', { size: `${Math.round(limit / 1048576)} MB` }))

export function AgentSessionDraft({ target, roster, paneLeft, actions }) {
  const [text, setText] = useState('')
  const [files, setFiles] = useState([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const filePicker = useRef(null)
  const sending = useRef(false)
  const staged = useRef(new WeakMap())
  const close = () => actions.closeNewChat()
  useEscape(close, !busy)
  const readOnly = Boolean(roster.readOnly)
  const canSend = !readOnly && !busy && (text.trim() !== '' || files.length > 0)
  const submit = async (event) => {
    event?.preventDefault()
    if (!canSend || sending.current) return
    sending.current = true
    setBusy(true)
    setError('')
    try {
      const images = []
      const attachments = []
      const limits = roster.imageLimits
      const picked = files.map(file => ({ file, image: (limits?.mediaTypes ?? IMAGE_TYPES).includes(file.type) }))
      const maxBatch = limits?.maxBatchBytes ?? BATCH_LIMIT
      let total = 0
      for (const { file, image } of picked) {
        const limit = (image ? limits?.maxImageBytes : limits?.maxFileBytes) ?? FILE_LIMIT
        const bytes = image ? Math.ceil(file.size / 3) * 4 : file.size
        if (bytes > limit) throw sizeError(limit)
        total += bytes
      }
      if (total > maxBatch) throw sizeError(maxBatch)
      for (const { file, image } of picked) {
        let id = staged.current.get(file)
        if (id === undefined) {
          const data = base64Of(new Uint8Array(await file.arrayBuffer()))
          const receipt = image ? await actions.stageImage(file.type, data, file.name) : await actions.stageFile(file.name, data, file.type)
          id = receipt.id
          staged.current.set(file, id)
        }
        if (image) images.push(id)
        else attachments.push(id)
      }
      await actions.submitAgentDraft(target, text.trim(), { images, files: attachments })
    } catch (failure) {
      if (failure?.code === 'bot/stale') staged.current = new WeakMap()
      setError(failure?.message ?? String(failure))
    } finally {
      sending.current = false
      setBusy(false)
    }
  }
  const placeholder = t('Message {name}', { name: target.name })
  return h('div', { className: 'bt-pane', style: { left: paneLeft } },
    h('form', { className: 'bt-newchat bt-agent-draft', role: 'dialog', 'aria-label': t('New session'), onSubmit: submit },
      h('div', { className: 'bt-create-head' },
        h('span', { className: 'bt-create-gap' }),
        h('span', { className: 'bt-create-title' }, target.name),
        h('button', { type: 'button', className: 'bt-x', 'aria-label': t('Close new chat'), disabled: busy, onClick: close }, '×')),
      h('div', { className: 'bt-nc-spacer' }),
      error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
      files.length ? h('div', { className: 'bt-agent-draft-files' }, files.map((file, index) => h('span', {
        key: `${file.name}:${index}`, className: 'bt-token',
      }, file.name, h('button', { type: 'button', disabled: busy, 'aria-label': t('Remove {name}', { name: file.name }),
        onClick: () => setFiles(current => current.filter(entry => entry !== file)) }, '×')))) : null,
      h('div', { className: 'bt-nc-compose' }, h('div', { className: 'bt-nc-card' },
        h('input', { ref: filePicker, type: 'file', multiple: true, hidden: true, onChange: (event) => {
          const picked = Array.from(event.target.files ?? [])
          setFiles(current => [...current, ...picked])
          event.target.value = ''
        } }),
        h('button', { type: 'button', className: 'bt-nc-plus', disabled: busy || readOnly, 'aria-label': t('Add files'), onClick: () => filePicker.current?.click() }, h(PlusIcon)),
        h('textarea', {
          autoFocus: true, rows: 2, value: text, placeholder, 'aria-label': placeholder, disabled: busy || readOnly,
          onChange: event => setText(event.target.value),
          onPaste: (event) => {
            const picked = Array.from(event.clipboardData?.files ?? [])
            if (!picked.length) return
            setFiles(current => [...current, ...picked])
            if (!event.clipboardData.getData('text/plain')) event.preventDefault()
          },
          onKeyDown: (event) => {
            if (event.key !== 'Enter' || event.shiftKey || event.altKey || isImeComposing(event)) return
            const modEnter = event.metaKey || event.ctrlKey
            if (submitModeForKey({ running: false, enterToSend: sendsOnEnter(roster.prefs), plainEnter: !modEnter, modEnter })) void submit(event)
          },
        }),
        h('button', { type: 'submit', className: 'bt-nc-send', disabled: !canSend, 'aria-label': t('Send message') }, h(ArrowUpIcon))))))
}
