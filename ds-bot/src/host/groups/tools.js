import { defineTool } from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import { GROUP_REF, output } from '../tools.js'
import { lineText, memberLine, ROOM_READ_MAX, transcript } from './helpers.js'
import { excerpt, headOf } from '../text.js'
import { GROUP_LINE_READ, TEXT_KEPT } from '../constants.js'

export function createGroupTools({ rt, gs, deps }) {
  const {
    bookOf,
    finalizing,
    laterPosts,
    saveSoon,
  } = gs

  const tool_1 = defineTool({
    name: 'group_relay',
    description: 'Group chat relay only. Deliver the latest user message to the Bots it calls in this group chat, and collect their replies.',
    parameters: {
      roundId: { type: 'string', description: 'Unique id of this relay round' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(_args, exec) {
      await rt.load()
      let room = rt.roomOf(exec.agent?.id)
      if (room === undefined) {
        const past = rt.pastOwners?.get(exec.agent?.id)
        if (past !== undefined && past.botId === undefined && past.roomId !== undefined) {
          room = rt.roomOf(past.roomId)
        }
      }
      if (room === undefined || rt.deletingRooms?.has(room.id)) return JSON.stringify({ error: 'Not a group chat' })
      deps.ensureRoomLog(room)
      const queued = rt.roomInbox.get(room.id) ?? []
      rt.roomInbox.delete(room.id)
      const from = Math.min(room.seq + 1, ...queued.map(post => post.logged).filter(seq => typeof seq === 'number'))
      const anchor = randomUUID()
      for (const post of queued) {
        if (post?.botId === undefined) {
          deps.clearFailedRoomLedgerHandover(room.id, { inboxId: post?.messageId, rpcId: post?.rpcId })
        }
      }
      rt.ledger.append(bookOf(room.id), { event: 'anchor', id: anchor, from, time: Date.now() })
      const running = deps.runningRound(room.id)
      if (running !== undefined) await deps.joinRound(room, running, queued, exec.agent)
      else if (finalizing.has(room.id)) laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...queued])
      else if (deps.hasBlockingPendingLedgerHead(room, queued)) {
        laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...queued])
        deps.schedulePendingRoomLedgerRetry(room.id)
      } else {
        const left = laterPosts.get(room.id) ?? []
        laterPosts.delete(room.id)
        deps.startRound(room, [...left, ...queued], exec.agent, exec.callId, anchor)
      }
      if (typeof rt.yieldToolTurn === 'function') rt.yieldToolTurn(exec, 'group_relay')
      else exec.concludeTurn?.()
      return JSON.stringify({ from, anchor })
    },
  })

  const tool_2 = defineTool({
    name: 'read_own_chat',
    description: 'Explore your own saved history archive (private chat parts, your own background tasks via `task`, or your own earlier parts in a joined group via `group`), including earlier parts and condensed messages. Supports: `view: "overview"` (catalog of all parts, counts, handoff notes, background tasks, and groups), `query` (full-text search across messages and/or tool calls via `scope`), `view: "tools"` or `tool`/`file`/`only_errors` (search past tool calls, file history, and errors to find `call_id`s), `view: "browse"` or `before_seq`/`after_seq` (sequential pagination through any part, optionally with `include_tools: true`), `around` + `offset` (read around an anchor and paginate past long messages), `part` alone (closing handoff note of that part), and `call_id` + `offset` (full saved output of any tool call). In a group chat, looking outside that group is visible to the group, so share only what the group needs.',
    parameters: {
      view: { type: 'string', enum: ['overview', 'browse', 'tools'], description: '"overview": catalog of parts (counts, notes), background tasks, and groups; "browse": paginate sequentially through a part; "tools": search or list past tool calls and outputs' },
      query: { type: 'string', description: 'Words to look for, separated by spaces. Matches all words first, then best partial matches. Omit to read latest messages or list filtered tool calls' },
      scope: { type: 'string', enum: ['messages', 'tools', 'all'], description: 'What `query` searches: "messages" (default), "tools" (tool names, args, file paths, and outputs), or "all" (both)' },
      around: { type: 'string', description: 'An anchor from an earlier result, such as "part 2 #1234": shows that message in full and nearby messages; also pins `call_id` pagination' },
      part: { type: 'integer', description: 'Part number: alone shows that part\'s closing handoff note; combined with `query`, `view`, `before_seq`/`after_seq`, `tool`, `file`, or `only_errors` restricts the query to that part' },
      before_seq: { type: 'integer', description: 'Paginate backwards through a part: read messages before this seq (oldest first)' },
      after_seq: { type: 'integer', description: 'Paginate forwards through a part: read messages after this seq (oldest first); pass -1 to start from the beginning of a part' },
      limit: { type: 'integer', description: 'Maximum results to return for search, browse, or tool queries (1–50, default 20)' },
      include_tools: { type: 'boolean', description: 'With `view: "browse"` (or `before_seq`/`after_seq`), interleave compact tool call markers (with call_id) in chronological order' },
      tool: { type: 'string', description: 'Filter past tool calls by tool name (case-insensitive substring, e.g. "bash", "edit")' },
      file: { type: 'string', description: 'Filter past tool calls by file path or filename (e.g. "parts.js" or "src/host/"); with `scope: "all"` also searches messages' },
      only_errors: { type: 'boolean', description: 'When true, list or search only failed tool calls and their error snippets' },
      call_id: { type: 'string', description: 'Recall the full saved output of an earlier tool call by its call_id (e.g. from tool search, browse, Recent tool activity, or after pruning)' },
      offset: { type: 'integer', description: 'Character offset for reading long messages via `around` or long tool outputs via `call_id`' },
      group: { type: 'string', description: 'Optional group id or name you belong to: query your own conversation parts in that group instead of your private chat' },
      task: { type: 'string', description: 'Optional id of a legacy archived background task (from `view: "overview"`): query that task\'s conversation and tool history' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const id = exec.agent?.id
      const owner = rt.groupOwners.get(id)
      const taskOwner = rt.taskOwners?.get(id)
      const botId = owner?.botId ?? taskOwner?.botId ?? rt.chatOwners.get(id)
      if (botId === undefined) return 'Only Bots on the team can use read_own_chat.'
      const member = rt.botOf(botId)
      const room = rt.roomOf(owner?.roomId ?? taskOwner?.roomId)
      const view = typeof args.view === 'string' ? args.view.trim().toLowerCase() : ''
      const scope = typeof args.scope === 'string' ? args.scope.trim().toLowerCase() : ''
      const query = String(args.query ?? '').trim().slice(0, 160)
      const around = String(args.around ?? '').trim().slice(0, 40)
      const callId = String(args.call_id ?? '').trim().slice(0, 120)
      const toolFilter = String(args.tool ?? '').trim().slice(0, 80)
      const fileFilter = String(args.file ?? '').trim().slice(0, 160)
      const onlyErrors = args.only_errors === true
      const includeTools = args.include_tools === true
      const beforeSeq = Number.isInteger(args.before_seq) ? args.before_seq : undefined
      const afterSeq = Number.isInteger(args.after_seq) ? args.after_seq : undefined
      const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(50, args.limit) : undefined
      const offset = Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 0
      const groupRef = args.group !== undefined && args.group !== null ? String(args.group).trim() : ''
      const taskRef = args.task !== undefined && args.task !== null ? String(args.task).trim() : ''

      let targetRoom
      if (groupRef !== '') {
        const picked = rt.pickRoom(groupRef, botId)
        if (picked.error) return picked.error
        if (!picked.room.members.includes(botId)) {
          return `You are not a member of "${picked.room.name}", so you have no own parts there.`
        }
        targetRoom = picked.room
      }
      let targetTask
      if (taskRef !== '') {
        targetTask = (member?.tasks ?? []).find(item => item?.id === taskRef)
        if (targetTask === undefined) {
          return `You have no background task "${taskRef}". Call read_own_chat with view "overview" to list your tasks.`
        }
        if (targetTask.roomId !== undefined) {
          const taskRoom = rt.roomOf(targetTask.roomId)
          if (taskRoom === undefined || !taskRoom.members.includes(botId)) {
            return `You are no longer a member of the group for task "${taskRef}".`
          }
          if (targetRoom !== undefined && targetRoom.id !== taskRoom.id) {
            return `Task "${taskRef}" belongs to group "${taskRoom.name}", not "${targetRoom.name}".`
          }
        } else if (targetRoom !== undefined) {
          return `Task "${taskRef}" is a private background task, not in group "${targetRoom.name}".`
        }
      }

      const targetRoomId = targetTask === undefined ? targetRoom?.id : undefined
      const targetTaskId = targetTask?.id
      const scopeLabel = targetTask !== undefined
        ? `Background task "${targetTask.title || targetTask.id}" (${targetTask.id})`
        : targetRoom !== undefined
          ? `Your parts in group "${targetRoom.name}"`
          : 'Your own chat'
      const askingSession = targetTaskId !== undefined
        ? (id === targetTask.sessionId ? id : undefined)
        : targetRoomId !== undefined
          ? (owner?.roomId === targetRoomId ? id : undefined)
          : (taskOwner?.roomId !== undefined ? rt.chatOf(botId) : id)
      const parts = targetTaskId !== undefined
        ? (rt.partsOfTask?.(botId, targetTaskId) ?? [])
        : targetRoomId !== undefined
          ? rt.partsOf(botId, targetRoomId)
          : rt.partsOfThread(botId, askingSession)
      const number = Number.isInteger(args.part) ? args.part : undefined
      const lookupRoomId = targetTask?.roomId ?? targetRoomId
      if (room !== undefined && member !== undefined && lookupRoomId !== room.id) {
        const text = callId !== '' ? `call ${callId}`
          : view !== '' ? view
            : query !== '' ? query
              : around !== '' ? `around ${around}`
                : toolFilter !== '' ? `tool ${toolFilter}`
                  : fileFilter !== '' ? 'file'
                    : onlyErrors ? 'errors'
                      : targetTaskId !== undefined ? 'task'
                        : number !== undefined ? `part ${number}` : ''
        deps.say(room, { who: member.name, botId: member.id, kind: 'lookup', text })
        saveSoon()
      }
      const warnSuffix = (failedParts) => (Array.isArray(failedParts) && failedParts.length > 0
        ? `\n(Warning: ${failedParts.length === 1 ? `part ${failedParts[0]}` : `parts ${failedParts.join(', ')}`} could not be read right now, so results from ${failedParts.length === 1 ? 'that part' : 'those parts'} may be incomplete.)`
        : '')
      const partsNote = parts.length > 1 ? `\n\n${scopeLabel} has ${parts.length} parts: ${rt.partIndex(parts)}. Call read_own_chat with part N for the note that closed an earlier part, view "overview" for counts and tasks, or words/filters to search all parts.` : ''
      const scopeOpts = { askingId: askingSession, roomId: targetRoomId, taskId: targetTaskId }
      const extraHint = [
        targetRoomId !== undefined ? `, group: ${JSON.stringify(targetRoom.name)}` : '',
        targetTaskId !== undefined ? `, task: ${JSON.stringify(targetTaskId)}` : '',
      ].join('')

      // 1) Recall full saved tool output by call_id.
      if (callId !== '') {
        const recalled = await rt.recallToolOutput?.(botId, callId, { ...scopeOpts, around, offset })
        const warn = warnSuffix(recalled?.failedParts)
        if (!recalled?.found) return `No saved tool output with call_id "${callId}" was found in ${scopeLabel.toLowerCase()}.${warn}${partsNote}`
        const status = recalled.ok ? 'ok' : 'error'
        const argNote = recalled.args ? ` · ${recalled.args}` : ''
        return `Tool output [${parts.length > 1 ? `part ${recalled.partNumber} ` : ''}#${recalled.seq} · ${rt.clock(recalled.time)}] ${recalled.name} (${recalled.callId}, ${status})${argNote}:\n${recalled.text}${warn}${partsNote}`
      }

      // 2) Structured catalog overview of parts, tasks, and joined groups.
      if (view === 'overview') {
        const summary = await rt.overviewOwnChat(botId, scopeOpts)
        const lines = [`${scopeLabel} overview (${summary.parts.length} ${summary.parts.length === 1 ? 'part' : 'parts'}):`]
        for (const p of summary.parts) {
          const span = `${rt.clock(p.startedAt)} – ${p.endedAt === undefined ? 'now' : rt.clock(p.endedAt)}`
          const counts = p.messages === null
            ? 'unindexed'
            : `${p.messages} msg, ${p.tools} tool${p.tools === 1 ? '' : 's'}${p.errors > 0 ? ` (${p.errors} err)` : ''}`
          const note = p.endedAt === undefined ? 'open' : p.hasNote ? `note: ${p.notePreview}` : 'no note'
          const unread = p.unreadable ? ' [unreadable right now]' : ''
          lines.push(`- part ${p.number} (${span}) · ${counts} · ${note}${unread}`)
        }
        if (summary.tasks.length > 0) {
          lines.push('', `Background tasks (${summary.tasks.length}; pass task: "<id>" to inspect):`)
          for (const item of summary.tasks) {
            const span = `${rt.clock(item.startedAt)} – ${item.endedAt === undefined ? item.status : rt.clock(item.endedAt)}`
            lines.push(`- task "${item.id}" · ${item.title} (${item.status}, ${span}, ${item.parts} ${item.parts === 1 ? 'part' : 'parts'})`)
          }
        }
        if (summary.groups.length > 0) {
          lines.push('', `Groups you belong to (${summary.groups.length}; pass group: "<name>" to inspect your own parts there):`)
          for (const g of summary.groups) {
            lines.push(`- "${g.name}" (${g.parts} ${g.parts === 1 ? 'part' : 'parts'})`)
          }
        }
        lines.push('', 'Tip: pass part N for a closing handoff note, view "browse" (with part / before_seq / after_seq / include_tools) to read sequentially, or view "tools" / scope "all" (with query / tool / file / only_errors) to search tool history.')
        return `${lines.join('\n')}${warnSuffix(summary.failedParts)}`
      }

      // 3) Sequential browsing / pagination through a part.
      if (view === 'browse' || (query === '' && around === '' && (beforeSeq !== undefined || afterSeq !== undefined))) {
        const browsed = await rt.browseOwnChat(botId, { ...scopeOpts, partNumber: number, beforeSeq, afterSeq, limit, includeTools })
        const warn = warnSuffix(browsed.failedParts)
        if (browsed.error) return `${browsed.error}${warn}${partsNote}`
        const partNum = browsed.part?.number ?? number ?? parts.length
        const totalParts = browsed.totalParts ?? parts.length
        const nav = []
        if (browsed.hasEarlier) {
          if (browsed.firstSeq !== undefined) nav.push(`part: ${partNum}, before_seq: ${browsed.firstSeq}`)
          else if (afterSeq !== undefined) nav.push(`part: ${partNum}, before_seq: ${afterSeq + 1}`)
          else nav.push(`view: "browse", part: ${partNum}`)
        } else if (partNum > 1) {
          nav.push(`view: "browse", part: ${partNum - 1} (earlier part)`)
        }
        if (browsed.hasLater) {
          if (browsed.lastSeq !== undefined) nav.push(`part: ${partNum}, after_seq: ${browsed.lastSeq}`)
          else if (beforeSeq !== undefined) nav.push(`part: ${partNum}, after_seq: ${beforeSeq - 1}`)
          else nav.push(`part: ${partNum}, after_seq: -1`)
        } else if (partNum < totalParts) {
          nav.push(`part: ${partNum + 1}, after_seq: -1 (next part)`)
        }
        const capHint = browsed.capped ? '\n(Older entries in this part were outside the log-only scan window; pass before_seq to continue scanning earlier.)' : ''
        const footer = nav.length > 0 ? `\n(Next page: pass ${nav.join(' or ')}${includeTools ? ', include_tools: true' : ''}${extraHint})` : ''
        if (browsed.lines.length === 0) {
          return `No messages in ${scopeLabel.toLowerCase()} part ${partNum} for that range.${capHint}${footer}${warn}${partsNote}`
        }
        return `${scopeLabel}, part ${partNum} (${browsed.lines.length} entries, oldest first):\n${browsed.lines.join('\n')}${capHint}${footer}${warn}${partsNote}`
      }

      // 4) Around an anchor (or paginated continuation of a long message via offset).
      if (query === '' && around !== '') {
        const found = await rt.aroundOwnChat(botId, around, askingSession, { roomId: targetRoomId, taskId: targetTaskId, offset })
        const warn = warnSuffix(found.failedParts)
        if (found.error) return `${found.error}${warn}${partsNote}`
        if (found.lines.length === 0) return `Nothing was said around ${around}.${warn}${partsNote}`
        const heading = found.continued ? `continued from ${around}` : found.exact ? `around ${around}` : `with no message at ${around}; the nearest ones`
        return `${scopeLabel} ${heading} (oldest first):\n${found.lines.join('\n')}${warn}${partsNote}`
      }

      // 5) Tool search / file history / failure inspection, or combined messages + tools search.
      const hasToolFilters = toolFilter !== '' || fileFilter !== '' || onlyErrors
      const wantToolsOnly = view === 'tools' || scope === 'tools' || (scope !== 'all' && hasToolFilters && (toolFilter !== '' || onlyErrors || query === ''))
      const wantCombined = scope === 'all' || (scope !== 'messages' && fileFilter !== '' && query !== '')
      if (wantToolsOnly) {
        const res = await rt.searchToolsOwnChat(botId, {
          ...scopeOpts, query, tool: toolFilter, file: fileFilter, onlyErrors, partNumber: number, limit,
        })
        const warn = warnSuffix(res.failedParts)
        if (res.error) return `${res.error}${warn}${partsNote}`
        if (res.lines.length === 0) {
          const desc = [query ? `"${query}"` : '', toolFilter ? `tool "${toolFilter}"` : '', fileFilter ? `file "${fileFilter}"` : '', onlyErrors ? 'errors' : ''].filter(Boolean).join(', ')
          return `No tool calls in ${scopeLabel.toLowerCase()} matched${desc ? ` (${desc})` : ''}.${warn}${partsNote}`
        }
        const heading = query !== '' && !res.every ? 'tool calls (best partial matches, oldest first)' : 'tool calls (oldest first)'
        return `${scopeLabel}, ${heading}:\n${res.lines.join('\n')}\n(Pass call_id and around to read full output, or around alone for surrounding messages.)${warn}${partsNote}`
      }
      if (wantCombined) {
        const effectiveQuery = query !== '' ? query : fileFilter
        const totalLimit = Math.max(1, Math.min(50, limit ?? 20))
        const [msgRes, toolRes] = await Promise.all([
          effectiveQuery !== '' ? rt.searchOwnChat(botId, effectiveQuery, { ...scopeOpts, partNumber: number, limit: totalLimit }) : Promise.resolve({ lines: [], every: true, failedParts: [] }),
          rt.searchToolsOwnChat(botId, { ...scopeOpts, query, tool: toolFilter, file: fileFilter, onlyErrors, partNumber: number, limit: totalLimit }),
        ])
        const warn = warnSuffix([...new Set([...(msgRes.failedParts ?? []), ...(toolRes.failedParts ?? [])])])
        if (msgRes.error || toolRes.error) return `${msgRes.error ?? toolRes.error}${warn}${partsNote}`
        const desc = [effectiveQuery ? `"${effectiveQuery}"` : '', toolFilter ? `tool "${toolFilter}"` : '', onlyErrors ? 'errors' : ''].filter(Boolean).join(', ')
        const CAP_NOTICE = '(Older messages were not searched.)'
        const hasCapNotice = msgRes.lines.at(-1) === CAP_NOTICE
        let msgLines = hasCapNotice ? msgRes.lines.slice(0, -1) : msgRes.lines
        let toolLines = toolRes.lines
        if (msgLines.length + toolLines.length > totalLimit) {
          const baseMsgQuota = totalLimit === 1 ? 1 : Math.ceil(totalLimit / 2)
          const baseToolQuota = totalLimit - baseMsgQuota
          const msgKeep = Math.min(msgLines.length, baseMsgQuota + Math.max(0, baseToolQuota - toolLines.length))
          const toolKeep = Math.min(toolLines.length, totalLimit - msgKeep)
          msgLines = msgKeep > 0 ? msgLines.slice(-msgKeep) : []
          toolLines = toolKeep > 0 ? toolLines.slice(-toolKeep) : []
        }
        if (msgLines.length === 0 && toolLines.length === 0) {
          return `Nothing in ${scopeLabel.toLowerCase()} matched${desc ? ` ${desc}` : ''}.${hasCapNotice ? `\n${CAP_NOTICE}` : ''}${warn}${partsNote}`
        }
        const sections = []
        if (msgLines.length > 0) sections.push(`Messages (${msgRes.every ? 'exact' : 'partial'}, oldest first):\n${msgLines.join('\n')}${hasCapNotice ? `\n${CAP_NOTICE}` : ''}`)
        if (toolLines.length > 0) sections.push(`Tool calls (oldest first; pass call_id and around to read the matching output):\n${toolLines.join('\n')}`)
        return `${scopeLabel}, combined search${desc ? ` for ${desc}` : ''}:\n\n${sections.join('\n\n')}${warn}${partsNote}`
      }

      // 6) Standalone `part` reads that part's closing handoff note (unchanged behavior).
      if (query === '' && number !== undefined) {
        const part = parts[number - 1]
        if (part === undefined) return `${scopeLabel} has no part ${number}.${partsNote}`
        if (part.endedAt === undefined) {
          return part.sessionId === id
            ? `Part ${number} is the current one; it is in your context.${partsNote}`
            : `Part ${number} is still open and has no closing handoff note yet. Search it with query, browse it with view "browse", or omit query for its latest messages.${partsNote}`
        }
        const note = rt.noteText(part)
        if (note === undefined && Number.isInteger(part.throughSeq)) {
          return `Part ${number} of ${scopeLabel.toLowerCase()} (${rt.clock(part.startedAt)} – ${rt.clock(part.endedAt)}) has no closing handoff note. Search it with query, browse it with view "browse", or omit query for its latest messages.${partsNote}`
        }
        const fallbackNote = targetTask !== undefined && part.number === parts.length && part.fallback === undefined
          ? '(none: this background task finished without a handoff note)'
          : '(none: the part ended on a context overflow)'
        return `Part ${number} of ${scopeLabel.toLowerCase()} (${rt.clock(part.startedAt)} – ${rt.clock(part.endedAt)}). The handoff note that closed it:\n${note ?? fallbackNote}${partsNote}`
      }

      // 7) Empty query: latest messages across the scope.
      if (query === '') {
        const failedParts = []
        const lines = await rt.latestOwnChat(botId, { ...scopeOpts, ...(limit !== undefined ? { limit } : {}), failedParts })
        const warn = warnSuffix(failedParts)
        return lines.length === 0 ? `${scopeLabel} is empty.${warn}${partsNote}` : `${scopeLabel} (oldest first):\n${lines.join('\n')}${warn}${partsNote}`
      }

      // 8) Default message search (with optional part restriction and tool-hit hint on miss).
      const { lines, every, error: partError, failedParts } = await rt.searchOwnChat(botId, query, { ...scopeOpts, partNumber: number, ...(limit !== undefined ? { limit } : {}) })
      const warn = warnSuffix(failedParts)
      if (partError) return `${partError}${warn}${partsNote}`
      if (lines.length === 0) {
        let toolHint = ''
        if (scope !== 'messages') {
          const toolHits = await rt.searchToolsOwnChat(botId, { ...scopeOpts, query, partNumber: number, limit: 3 }).catch(() => ({ lines: [] }))
          if (toolHits.lines.length > 0) {
            toolHint = `\n(${toolHits.lines.length} matching tool call${toolHits.lines.length === 1 ? '' : 's'} found; pass scope: "tools" or view: "tools" to search tool history.)\n${toolHits.lines.join('\n')}`
          }
        }
        return `Nothing in ${scopeLabel.toLowerCase()} mentions "${query}".${toolHint}${warn}${partsNote}`
      }
      const heading = every ? `messages mentioning "${query}"` : `no message has all of "${query}"; messages with the most of these words`
      return `${scopeLabel}, ${heading} (oldest first):\n${lines.join('\n')}${warn}${partsNote}`
    },
  })

  const tool_3 = defineTool({
    name: 'read_group_chat',
    description: 'Read the latest messages of a group chat, including what you said there. You speak in groups from separate conversations, so your own chat does not show them. Main Bots may read any group; others the groups they are in.',
    parameters: {
      group: GROUP_REF,
      seq: { type: 'integer', description: 'Read one message whole: the seq that a cut message or a memory source names, however old' },
      before_seq: { type: 'integer', description: 'Paginate backwards through the group ledger: read up to 30 earlier messages before this seq (oldest first), with #seq prefixes' },
      query: { type: 'string', description: 'Words to find in everything said in this group, newest first' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (rt.botOf(self) === undefined) return 'Only Bots on the team can read group chats.'
      const { room, error } = rt.pickRoom(args.group, self)
      if (error) return error
      deps.ensureRoomLog(room)
      if (args.seq !== undefined) {
        const seq = Number(args.seq)
        const line = room.log.find(entry => entry.seq === seq)
        if (line !== undefined) return lineText(deps.projectRoomLine(room, line), deps.memberText(room)(line))
        let kept = await rt.groupLine(room.id, seq).catch(() => undefined)
        let unrecovered
        if (kept === undefined && Number.isInteger(seq) && seq >= 1 && seq <= room.seq) {
          await deps.backfillGroupLog(room.id, seq - 1).catch((error) => { unrecovered = error })
          kept = await rt.groupLine(room.id, seq).catch(() => undefined)
        }
        // A recovery that failed is not a message that does not exist: a later read may find it.
        if (kept === undefined && unrecovered !== undefined) return `Message ${args.seq} of "${room.name}" could not be recovered just now (${unrecovered?.message ?? unrecovered}). Try again later.`
        return kept === undefined ? `"${room.name}" has no message ${args.seq}.` : lineText(kept, headOf(kept.text ?? '', GROUP_LINE_READ))
      }
      if (typeof args.query === 'string' && args.query.trim() !== '') {
        const terms = args.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
        const matchTerm = (text) => {
          const lower = text.toLowerCase()
          return terms.find(term => lower.includes(term)) ?? terms[0] ?? ''
        }
        const found = await rt.searchGroupLog(room.id, args.query).catch(() => [])
        return found.length === 0 ? `Nothing said in "${room.name}" has "${args.query}".` : `In "${room.name}" (newest first):\n${found.map(line => `#${line.seq} ${lineText(line, excerpt(line.text ?? '', matchTerm(line.text ?? ''), TEXT_KEPT))}`).join('\n')}`
      }
      const short = (line) => {
        line = deps.projectRoomLine(room, line)
        if (line.text === undefined) return ''
        const length = line.length ?? line.text.length
        return length <= TEXT_KEPT ? line.text : `${headOf(line.text, TEXT_KEPT)}… (cut; ${length} characters in all; read_group_chat with seq ${line.seq} reads it whole)`
      }
      if (args.before_seq !== undefined) {
        const before = Number(args.before_seq)
        if (!Number.isInteger(before) || before < 1) return 'before_seq must be a positive integer.'
        const collectBefore = () => {
          const book = bookOf(room.id)
          const all = rt.ledger.records(book)
          const { legacySkippedAll } = deps.dispatchedStateOf(all)
          const legacyUserEvents = deps.collectLegacyUserEventSeqs(book, all)
          const collected = []
          for (let i = all.length - 1; i >= 0; i -= 1) {
            const record = all[i]
            if (!memberLine(record) || !Number.isInteger(record.seq) || record.seq >= before) continue
            if (deps.isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)) continue
            collected.push(record)
            if (collected.length > ROOM_READ_MAX) break
          }
          return collected
        }
        let collected = collectBefore()
        if (collected.length <= ROOM_READ_MAX && before > 1) {
          try {
            await deps.backfillGroupLog(room.id, 0)
          } catch (error) {
            return `Messages in "${room.name}" before #${before} could not be recovered just now (${error?.message ?? error}). Try again later.`
          }
          collected = collectBefore()
        }
        const hasMore = collected.length > ROOM_READ_MAX
        const page = collected.slice(0, ROOM_READ_MAX).reverse()
        if (page.length === 0) return `No earlier messages in "${room.name}" before #${before}.`
        const body = page.map(line => `#${line.seq} ${lineText(deps.projectRoomLine(room, line), short(line))}`).join('\n')
        const footer = hasMore ? `\n(Older messages exist; pass before_seq: ${page[0].seq} to read earlier.)` : ''
        return `Earlier in "${room.name}" before #${before} (oldest first):\n${body}${footer}`
      }
      const lines = room.log.slice(-ROOM_READ_MAX)
      if (lines.length === 0) return `"${room.name}" has no messages yet.`
      let hasEarlier = false
      if (lines[0].seq > 1) {
        const book = bookOf(room.id)
        const oldestLedgerSeq = rt.ledger.firstSeq(book)
        if (oldestLedgerSeq !== undefined && oldestLedgerSeq > 1) {
          hasEarlier = true
        } else if (oldestLedgerSeq !== undefined && oldestLedgerSeq < lines[0].seq) {
          const { bySeq } = rt.ledger.open(book)
          const allRecords = rt.ledger.records(book)
          const { legacySkippedAll } = deps.dispatchedStateOf(allRecords)
          const legacyUserEvents = deps.collectLegacyUserEventSeqs(book, allRecords)
          for (let seq = lines[0].seq - 1; seq >= oldestLedgerSeq; seq -= 1) {
            const record = bySeq.get(seq)
            if (record !== undefined && memberLine(record) && !deps.isLegacyColdDuplicateRecord(record, legacySkippedAll, legacyUserEvents)) {
              hasEarlier = true
              break
            }
          }
        }
      }
      const footer = hasEarlier ? `\n(Showing messages #${lines[0].seq}–#${lines.at(-1).seq}; pass before_seq: ${lines[0].seq} to read earlier.)` : ''
      return `Latest in "${room.name}" (oldest first):\n${transcript(lines, short, line => deps.projectRoomLine(room, line))}${footer}`
    },
  })

  return {
    tool_1,
    tool_2,
    tool_3,
  }
}
