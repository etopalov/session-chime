import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Entry, EntryKind, Inbox, Prefs } from '../types'

type Engine = EngineInterface
type Sound = 'done' | 'attention'
// A tool call in flight: what tool.check said of it, whether it put a dialog to the person,
// and when that was answered.
type Call = {
  agentId: string | undefined
  tool: string
  isAsk: boolean
  mayAsk: boolean
  checked: string | undefined
  askedAt: number
  answeredAt: number
}

const PANE = 'chime-inbox'
const PANE_TITLE = 'Sessions waiting'
const POLL_MS = 2000
const LIVENESS_MS = 60_000
const MAX_AGE_MS = 24 * 60 * 60 * 1000
const DEDUPE_MS = 3000
// A call whose form a settings hook filled in is over this soon.
const SETTLE_MS = 200
// Work that ends right behind the answer wakes the session at once: one chime is enough for both.
const ECHO_MS = 5000
// About two lines of a row.
const REASON_CHARS = 100
const TITLE_WAIT_MS = 1500
const LINK = 'claude://claude.ai/epitaxy/'
const SOUND: Record<Sound, string> = { done: 'sounds/done.wav', attention: 'sounds/attention.wav' }
// Tools that always stop and wait for the person when the main loop calls them.
const PERSON_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])
// Prompts the person sent: typed in the app or a terminal, or from a phone. In the app `sdk` is the app's own
// follow-up: a session's first task from another session, a wake-up, a CI event, a restart after a limit.
const PERSON_ORIGINS = new Set(['composer', 'bridge'])
// Background work that may never end on its own: never wait for it before chiming.
const OPEN_ENDED = new Set(['shell', 'monitor'])
// Each status as the desktop draws it (a stroke icon in a mid tone that reads on light and
// dark alike) and as the terminal does (a glyph in a theme color).
const ICON = {
  done: { label: 'Finished', mark: '✓', theme: 'success', stroke: '#3E9E6F', paths: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.6 2.6L16 9.6"/>' },
  input: { label: 'Needs your input', mark: '●', theme: 'permission', stroke: '#5B78EE', paths: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>' },
  error: { label: 'Stopped', mark: '✕', theme: 'error', stroke: '#D9574C', paths: '<path d="M12 3.5l9 16H3z"/><path d="M12 10v4"/><path d="M12 17.2v.1"/>' },
  muted: { label: 'Muted', mark: '♪', theme: 'inactive', stroke: '#8A887F', paths: '<path d="M11 5L6 9H3v6h3l5 4z"/><path d="M22 9l-6 6"/><path d="M16 9l6 6"/>' },
  clear: { label: 'Nothing waiting', mark: '✓', theme: 'inactive', stroke: '#8A887F', paths: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.6 2.6L16 9.6"/>' },
} as const
const USAGE = [
  '/chime                open the Sessions waiting inbox',
  '/chime test           play both sounds',
  '/chime mute | unmute  silence or restore chimes in every session',
  '/chime volume <0-200> set the volume, in percent',
  '/chime clear          empty the inbox',
].join('\n')

const inbox = atom({ plugin: 'session-chime', key: 'inbox' } as const, { entries: [], now: 0 })
const prefs = atom({ plugin: 'session-chime', key: 'prefs' } as const, {
  isMuted: false,
  volume: 100,
})
const title = atom({ plugin: 'session-chime', key: 'title' } as const, '')

// This copy's own bookkeeping; a reload starts it over from session.start.
// Sessions share what they post through files under ~/.claude/session-chime.
const local = {
  minMs: 15_000,
  shouldAutoOpen: true,
  // A `claude` run from inside another session's shell: the mod stays out of it.
  isOff: false,
  dir: '',
  id: '',
  link: null as string | null,
  // A terminal takes a prompt typed over a running turn at once; the app, or another host, as a step reads it.
  isTerminal: false,
  cwd: '',
  lastSeenAt: 0,
  lastPingAt: 0,
  // Where a stretch of work began, while it waits on background agents or workflows.
  heldSince: undefined as number | undefined,
  // Whether finished background work has been reported since the last turn ended, and whether the held
  // time waits for such a report: work that was stopped never sends one.
  hasWoken: false,
  isHoldStale: false,
  lastDoneAt: 0,
  // The person's latest answer to a dialog in this turn: the work before it is theirs to see.
  answeredAt: 0,
  // The background work in flight as the turn ended, in words; '' for none. A turn that fails does not
  // say: there the last one that did counts, less what a notification since has said is over.
  running: '',
  lastTasks: new Map<string, string>(),
  // Workflows the main loop launched this turn, by the task id their launch returned: a turn that then fails or is
  // stopped raises no classic.Stop to list them.
  launched: [] as { id: string | undefined; type: string }[],
  // The background work the held time waits for, by id, as the Stop that held it listed it.
  heldIds: new Set<string>(),
  // All the work the held time has waited for since it began, by id: only a report of that wakes it. A shell's or a
  // monitor's, or one of work started since, says nothing of a workflow that the app's stop ended.
  waitIds: new Set<string>(),
  // The work a busy turn found gone from what the held time waited for, and where that time began: if a report of
  // it still comes, it had only ended in that turn's last step, and the stretch goes back to that start.
  goneIds: new Set<string>(),
  goneSince: undefined as number | undefined,
  // Why this turn failed, and whether the last one did: a loop that keeps failing pings once.
  failure: null as string | null,
  isFailing: false,
  // Whether the person started this turn (and the next), so a shell's finish needs no chime; and whether
  // the session starts the next one itself (a report of background work, a schedule, the app).
  isTurnByPerson: false,
  isNextTurnByPerson: false,
  isNextTurnOwn: false,
  // Prompts the person typed over a running turn, to know their turn when it starts; and, in a terminal,
  // whether one waits for the running turn to read it, which it does after a tool call.
  typedOver: new Set<string>(),
  isTypedOver: false,
  // Background shells in flight, by id, since when; and the longest that ended this turn.
  shells: new Map<string, number>(),
  shellRanMs: 0,
  // Background tasks a notification told of since the last classic.Stop, by id.
  reported: new Set<string>(),
  calls: new Map<string, Call>(),
  // MCP forms up, by the tool prefix of their server: how many, and whether the person was told. An elicitation
  // does not say which of the server's open calls it is for, so it belongs to the server while any of them runs.
  forms: new Map<string, { count: number; isAsked: boolean }>(),
  writes: Promise.resolve(),
  cache: new Map<string, { mtimeMs: number; value: unknown }>(),
}

export const register: Register = (on, options) => {
  local.minMs = Number(options.minSeconds ?? 15) * 1000
  local.shouldAutoOpen = options.autoOpenInbox !== false

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // The engine's shell tool sets these for the processes it starts; a session's own engine has neither.
    const isLeaked =
      (await $.env.get('CLAUDECODE')) !== undefined || (await $.env.get('CLAUDE_CODE_SESSION_ID')) !== undefined
    // A `claude -p` or SDK run from a session's shell stays out. A person's own terminal session in a
    // tmux or editor that inherited those stays on, under its own id rather than the parent's.
    local.isOff = isLeaked && !e.isInteractive
    if (local.isOff) return started
    const home = (await $.env.get('HOME')) ?? ''
    const hostId = isLeaked ? undefined : await $.env.get('CLAUDE_CODE_HOST_SESSION_ID')
    local.dir = `${home}/.claude/session-chime`
    local.id = hostId ?? `cli_${await $.session.id()}`
    local.link = hostId === undefined ? null : LINK + hostId
    local.isTerminal = e.isInteractive === true
    local.cwd = e.cwd
    local.lastSeenAt = await $.clock.now()
    await $.command.register({
      name: 'chime',
      description: 'Session chime: open the inbox, test, mute, unmute, volume, clear',
      argumentHint: '[test|mute|unmute|volume <0-200>|clear]',
      immediate: true,
    })
    await poll($)
    $.clock.every(POLL_MS, () => void poll($))
    $.clock.every(LIVENESS_MS, () => void prune($))
    void refreshTitle($)
    return started
  })

  on('session.end', async ($, e, next) => {
    // A dialog dies with its process; a terminal session or a /clear leaves nothing to come back to.
    const kind = local.link === null || e.reason === 'clear' ? undefined : 'input'
    if (!local.isOff) await enqueue(() => clearOwn($, kind, false))
    return next(e)
  })

  on('classic.UserPromptSubmit', async ($, e, next) => {
    const named = e.session_title
    if (!local.isOff && named !== undefined && named !== '') await update($, title, () => named)
    return next(e)
  })

  // The person is back: this session no longer waits on them. System-started turns leave the row be.
  on('prompt.submit', async ($, e, next) => {
    if (local.isOff) return next(e)
    if (e.isMeta === true) {
      // Not typed by the person (another session's message, the app's synthetic follow-up): a turn it starts
      // is the session's own, and runs none of the prompts the person queued.
      if (e.turnId === undefined) {
        local.isNextTurnByPerson = false
        local.isNextTurnOwn = true
      }
      return next(e)
    }
    if (e.origin.kind === 'task-notification') {
      const ids = [...e.text.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map(match => match[1] ?? '')
      if (ids.length === 0 || local.heldIds.size === 0 || ids.some(id => local.waitIds.has(id))) local.hasWoken = true
      if (local.heldSince !== undefined && local.goneSince !== undefined && ids.some(id => local.goneIds.has(id))) {
        local.heldSince = Math.min(local.heldSince, local.goneSince)
        local.waitIds = new Set([...local.waitIds, ...local.goneIds])
        local.goneSince = undefined
        local.hasWoken = true
      }
      // The work it tells of is over, even if the turn that reports it fails.
      for (const id of ids) {
        local.reported.add(id)
        local.lastTasks.delete(id)
        local.launched = local.launched.filter(one => one.id !== id)
      }
    }
    const isByPerson = PERSON_ORIGINS.has(e.origin.kind) || (e.origin.kind === 'sdk' && local.link === null)
    if (e.turnId === undefined) {
      local.isNextTurnByPerson = isByPerson
      local.isNextTurnOwn = !isByPerson
    }
    if (!isByPerson) {
      // At work again, say after a usage limit: the stop it posted is over, unless it fails once more.
      if (e.turnId === undefined) void enqueue(() => clearOwn($, 'error'))
      return next(e)
    }
    // Back after a failure, they have seen the work before it.
    if (local.isFailing) local.heldSince = undefined
    local.isFailing = false
    void enqueue(() => clearOwn($))
    void refreshTitle($)
    if (e.turnId === undefined) return next(e)
    // Typed over a running turn. The app, or another host, hands it over as the turn's next step reads it. A
    // terminal takes it at once, and the turn reads it after a tool call; typed during the last step, it runs as a
    // turn of its own.
    const submitted = await next(e)
    if (submitted.drop === undefined) {
      local.typedOver.add(submitted.text)
      if (local.isTerminal) local.isTypedOver = true
      else local.isTurnByPerson = true
    }
    return submitted
  })

  // In a terminal the person can take what they queued back into the box, to edit it: no step reads it then.
  on('prompt.change', async ($, e, next) => {
    if (local.isTypedOver && [...local.typedOver].some(text => text !== '' && e.text.includes(text))) {
      local.isTypedOver = false
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (local.isOff || e.agentId !== undefined) return next(e)
    local.running = ''
    local.launched = []
    local.failure = null
    local.answeredAt = 0
    local.isTurnByPerson = local.isNextTurnByPerson
    local.isNextTurnByPerson = false
    const isOwn = local.isNextTurnOwn
    local.isNextTurnOwn = false
    // A turn the session starts itself does not start with the person's prompts. In a terminal, one queued is read
    // by its first step after a tool call, as by the turn it was typed over; else it waits for a turn of its own.
    if (isOwn) return next(e)
    local.isTypedOver = false
    // A prompt the person queued during the last turn runs now as its own: they are back.
    const isQueued = [...local.typedOver].some(text => text !== '' && e.text.includes(text))
    local.typedOver.clear()
    if (isQueued) {
      local.isTurnByPerson = true
      void enqueue(() => clearOwn($))
    }
    return next(e)
  })

  // Raised before the turn ends: what background work is still in flight.
  on('classic.Stop', async ($, e, next) => {
    if (!local.isOff && e.agent_id === undefined) {
      const tasks = e.background_tasks ?? []
      const now = await $.clock.now()
      const lasting = tasks.filter(task => !OPEN_ENDED.has(task.type))
      local.running = countText(lasting.map(task => task.type))
      local.lastTasks = new Map(lasting.map(task => [task.id, task.type]))
      // Shells alone: a monitor that times out or is re-armed has finished nothing.
      const shells = new Map(
        tasks.filter(task => task.type === 'shell').map(task => [task.id, local.shells.get(task.id) ?? now] as const),
      )
      for (const [id, since] of local.shells) {
        if (!shells.has(id)) local.shellRanMs = Math.max(local.shellRanMs, now - since)
      }
      local.shells = shells
      local.reported.clear()
      // Listed now, by id.
      local.launched = []
    }
    return next(e)
  })

  // Raised in place of classic.Stop when the turn fails.
  on('classic.StopFailure', async ($, e, next) => {
    if (e.agent_id === undefined) {
      local.failure = failureText(e.last_assistant_message)
      // What this turn launched is in flight as what the last Stop listed is: a later turn that fails too still
      // finds it there.
      for (const one of local.launched) if (one.id !== undefined) local.lastTasks.set(one.id, one.type)
      local.launched = local.launched.filter(one => one.id === undefined)
      local.running = heldWork()
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (local.isOff || e.agentId !== undefined) return result
    const now = await $.clock.now()
    const agents = (await $.agent.list()).filter(agent => agent.status === 'running' || agent.status === 'pending')
    const running = local.running || countText(agents.map(() => 'subagent'))
    const isBusy = running !== ''
    // A turn that failed raised no classic.Stop: the shells it was told had ended stop counting here, not at
    // whatever turn comes next, hours later.
    for (const id of local.reported) {
      const since = local.shells.get(id)
      if (since === undefined) continue
      local.shellRanMs = Math.max(local.shellRanMs, now - since)
      local.shells.delete(id)
    }
    local.reported.clear()
    // A shell that finished while the person was away counts as the work it did.
    const shellRanMs = local.isTurnByPerson ? 0 : local.shellRanMs
    local.shellRanMs = 0
    // A report this turn took in is spent with it, even when the turn is stopped.
    const hasWoken = local.hasWoken
    local.hasWoken = false
    if (e.reason === 'aborted') {
      // The person stopped it, so they are here; background work still running counts from now. No Stop
      // reports that work on an interrupt: what the last one reported counts, as on a failure.
      local.heldSince = isBusy || heldWork() !== '' ? now : undefined
      // The hold starts over, with none of the last stretch's bookkeeping.
      local.heldIds = heldIdsNow()
      local.waitIds = new Set(local.heldIds)
      local.isHoldStale = false
      local.goneSince = undefined
      return result
    }
    if (!hasWoken && local.isHoldStale) local.heldSince = undefined
    // Busy, but with none of the work the held time waits for, and no report of it came: that work was
    // stopped. What runs now is new, and counts from this turn.
    const isHeldGone = local.heldIds.size > 0 && ![...local.heldIds].some(id => local.lastTasks.has(id))
    if (isBusy && !hasWoken && local.running !== '' && isHeldGone) {
      // Or it ended in this turn's last step, and its report is still to come: then the stretch goes on.
      local.goneIds = local.heldIds
      local.goneSince = local.heldSince
      local.heldSince = undefined
    }
    local.isHoldStale = !isBusy && !hasWoken && local.heldSince !== undefined
    const heldSince = local.isHoldStale ? undefined : local.heldSince
    const startedAt = Math.max(heldSince ?? now - e.durationMs, local.answeredAt)
    // Not all done yet: the session wakes when that work finishes, and that turn chimes for the whole stretch.
    if (isBusy) {
      const ids = local.running === '' ? new Set<string>() : heldIdsNow()
      local.waitIds = local.heldSince === undefined ? new Set(ids) : new Set([...local.waitIds, ...ids])
      local.heldSince = startedAt
      local.heldIds = ids
    } else if (!local.isHoldStale) {
      local.heldSince = undefined
      local.goneSince = undefined
    }
    const turnMs = Math.min(e.durationMs, now - local.answeredAt)
    const ranMs = isBusy ? turnMs : Math.max(now - startedAt, shellRanMs)
    const kind: EntryKind = e.reason === 'answer' ? 'done' : 'error'
    const isFailingStill = kind === 'error' && local.isFailing
    local.isFailing = kind === 'error'
    // A failure is news however soon it came. An answer is after some work, and while the rest still runs
    // only to the person who asked for it: turns the session started itself stay quiet until the end.
    const isNews = kind === 'error' ? !isFailingStill : ranMs >= local.minMs && (!isBusy || local.isTurnByPerson)
    const detail =
      e.reason === 'refusal' ? 'Stopped: the model declined'
      : kind === 'error' ? `Stopped: ${local.failure ?? 'an error'}`
      : isBusy ? `Answered, ${running} still running`
      : null
    if (!isNews) {
      // Still failing by itself: no second ping, but the row comes back, saying why this time.
      if (isFailingStill) await enqueue(() => restoreOwn($, detail))
      return result
    }
    const isEcho = kind === 'done' && now - local.lastDoneAt < ECHO_MS
    if (kind === 'done') local.lastDoneAt = now
    if (!isEcho) await chime($, kind === 'done' ? 'done' : 'attention')
    await refreshTitle($)
    await enqueue(async () => {
      // A background agent's dialog may still be open: its row stays, as that is what holds the session up.
      const own = await readJson<Entry>($, ownPath())
      if (own?.kind !== 'input' || own.isCleared) await post($, kind, ranMs, detail)
    })
    return result
  })

  on('tool.call', async ($, e, next) => {
    if (local.isOff) return next(e)
    const call: Call = {
      agentId: e.agentId,
      tool: String(e.tool),
      isAsk: false,
      mayAsk: false,
      checked: undefined,
      askedAt: 0,
      answeredAt: 0,
    }
    local.calls.set(e.tool_use_id, call)
    if (PERSON_TOOLS.has(call.tool) && call.agentId === undefined) {
      call.askedAt = await $.clock.now()
      void needsYou($, waitingOn(call.tool))
    }
    try {
      const answer = await next(e)
      // A workflow runs on in the background once launched.
      if (call.tool === 'Workflow' && call.agentId === undefined && answer.deny === undefined && answer.isError !== true) {
        const id = (answer.result as { taskId?: unknown } | undefined)?.taskId
        local.launched.push({ id: typeof id === 'string' ? id : undefined, type: 'workflow' })
      }
      return answer
    } finally {
      local.calls.delete(e.tool_use_id)
      // The step after the main loop's tool calls reads what the person typed over the turn meanwhile; a call that
      // another plugin makes on its own (a pane refreshing a file, say) is not one of them.
      if (call.agentId === undefined && next.origin.plugin === 'engine' && local.isTypedOver) {
        local.isTypedOver = false
        local.isTurnByPerson = true
      }
      // A server with no call left open waits on no form of its own.
      let wasFormAsked = false
      for (const [prefix, form] of local.forms) {
        if (isCalling(prefix)) continue
        local.forms.delete(prefix)
        wasFormAsked ||= form.isAsked
      }
      if (call.askedAt > 0 || wasFormAsked) {
        // Refused, or a question answered: the call's end is the answer.
        const answeredAt = call.answeredAt || (await $.clock.now())
        local.answeredAt = Math.max(local.answeredAt, answeredAt)
        if (!isAsking()) void enqueue(() => clearOwn($, 'input'))
      }
    }
  })

  // What the permission check made of each call, so a dialog can be matched to its own call.
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    const call = e.tool_use_id === undefined ? undefined : local.calls.get(e.tool_use_id)
    if (call !== undefined) {
      call.isAsk = verdict.decision === 'ask'
      // A background agent's ask has nobody to answer it.
      call.mayAsk = call.isAsk && e.approver !== undefined
      call.checked = JSON.stringify(e.input)
    }
    return verdict
  }).catch(($, e, next) => next(e))

  // Raised before a permission dialog shows; the hooks beneath may still settle it.
  on('classic.PermissionRequest', async ($, e, next) => {
    const answer = await next(e)
    if (local.isOff || answer.decision !== undefined || answer.block !== undefined) return answer
    const call = askedBy(e.tool_name, e.agent_id, JSON.stringify(e.tool_input))
    // No open call: already announced, already answered, or a background ask nobody sees.
    if (call === undefined) return answer
    call.askedAt = await $.clock.now()
    void needsYou($, waitingOn(e.tool_name))
    return answer
  }).catch(($, e, next) => next(e))

  // An MCP server's form, or its link to open: no permission request comes with it.
  on('classic.Elicitation', async ($, e, next) => {
    const wants = e.mode === 'url' ? 'Wants you to open a link' : 'Has a form for you to fill in'
    const answer = await next(e)
    const prefix = toolPrefix(e.mcp_server_name)
    if (isCalling(prefix)) {
      const form = local.forms.get(prefix) ?? { count: 0, isAsked: false }
      form.count += 1
      local.forms.set(prefix, form)
      // A settings hook that fills it in does not say so, but the server's calls are soon over, and an
      // engine that reports the session's state does not report it waiting.
      $.clock.after(SETTLE_MS, async () => {
        const status = await sessionStatus($)
        if (local.forms.get(prefix) !== form || form.count === 0) return
        if (status !== undefined && status !== 'waiting') return
        form.isAsked = true
        await needsYou($, wants)
      })
    }
    return answer
  })

  // A form was filled in, declined or cancelled, while its call goes on.
  on('classic.ElicitationResult', async ($, e, next) => {
    const prefix = toolPrefix(e.mcp_server_name)
    const form = local.forms.get(prefix)
    if (form !== undefined && form.count > 0) {
      form.count -= 1
      if (form.count === 0) local.forms.delete(prefix)
      local.answeredAt = await $.clock.now()
      if (!isAsking()) void enqueue(() => clearOwn($, 'input'))
    }
    return next(e)
  })

  // The tool ran, or ran and failed: it was approved when it started, `duration_ms` before now.
  on('classic.PostToolUse', async ($, e, next) => {
    await markAnswered($, e.tool_use_id, e.duration_ms)
    return next(e)
  })

  on('classic.PostToolUseFailure', async ($, e, next) => {
    await markAnswered($, e.tool_use_id, e.duration_ms)
    return next(e)
  })

  on('command.run', { command: 'chime' }, async ($, e) => {
    const [verb = '', value] = e.args.trim().toLowerCase().split(/\s+/)
    switch (verb) {
      case '':
        await $.ui.open({ id: PANE, title: PANE_TITLE, focus: true })
        return { text: 'Opened the Sessions waiting inbox.' }
      case 'test': {
        const { volume } = await read($, prefs)
        play($, 'done', volume)
        $.clock.after(1600, () => play($, 'attention', volume))
        return { text: 'Playing the done chime, then the needs-input ping.' }
      }
      case 'mute':
        await setPrefs($, current => ({ ...current, isMuted: true }))
        return { text: 'Chimes muted in every session. /chime unmute turns them back on.' }
      case 'unmute':
        await setPrefs($, current => ({ ...current, isMuted: false }))
        return { text: 'Chimes are back on in every session.' }
      case 'volume': {
        const percent = Math.round(Number(value))
        if (value === undefined || !Number.isFinite(percent) || percent < 0 || percent > 200) {
          const { volume } = await read($, prefs)
          return { text: `Volume is ${volume}%. Set it with /chime volume <0-200>.` }
        }
        await setPrefs($, current => ({ ...current, volume: percent }))
        play($, 'done', percent)
        return { text: `Volume set to ${percent}% in every session.` }
      }
      case 'clear': {
        const { entries } = await read($, inbox)
        await dismiss($, entries)
        return { text: `Cleared ${entries.length} from the inbox.` }
      }
      default:
        return { text: USAGE }
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const table = $.ui.resolve(e)
    const { Box, Button, Text } = table
    const { entries, now } = await read($, inbox)
    const { isMuted } = await read($, prefs)
    const waiting = entries.filter(entry => entry.kind !== 'done')
    const finished = entries.filter(entry => entry.kind === 'done')
    // The terminal draws no Svg: there the status is a glyph.
    const icon = (status: keyof typeof ICON, size = 16) =>
      'Svg' in table ? (
        <table.Svg source={svg(ICON[status])} alt={ICON[status].label} width={size} height={size} />
      ) : (
        <Text color={ICON[status].theme}>{ICON[status].mark}</Text>
      )
    const text = (entry: Entry, isUrgent: boolean) => (
      <Box flexDirection="column" flexGrow={1} minWidth={0}>
        <Text weight="semibold" wrap="truncate">{entry.title}</Text>
        {isUrgent && (
          <Text size="footnote" weight="medium" color={ICON[entry.kind].theme}>{detailOf(entry)}</Text>
        )}
        {!isUrgent && entry.detail && <Text size="footnote">{entry.detail}</Text>}
        <Text size="footnote" dimColor>{metaOf(entry, now)}</Text>
      </Box>
    )

    return (
      <Box flexDirection="column" gap="md">
        <Box flexDirection="row" gap="sm" alignItems="center">
          <Text weight="semibold">Sessions waiting</Text>
          {entries.length > 0 && <Text weight="semibold" dimColor>{String(entries.length)}</Text>}
          <Box flexGrow={1} />
          <Button
            key="mute"
            label={isMuted ? 'Unmute' : 'Mute'}
            variant={isMuted ? 'primary' : 'secondary'}
            onPress={() => setPrefs($, current => ({ ...current, isMuted: !current.isMuted }))}
          />
        </Box>
        {isMuted && (
          <Box flexDirection="row" gap="sm" alignItems="center" borderStyle="round" borderDimColor paddingX="sm" paddingY="xs">
            {icon('muted')}
            <Text size="footnote">Chimes are off in every session. The inbox still fills.</Text>
          </Box>
        )}
        {entries.length === 0 && (
          <Box flexDirection="column" alignItems="center" gap="xs" paddingY="lg">
            {icon('clear', 32)}
            <Text weight="semibold">You're all caught up</Text>
            <Text size="footnote" dimColor>
              Sessions show up here when they finish or need you. Click Open to jump straight to one.
            </Text>
          </Box>
        )}
        {waiting.length > 0 && (
          <Box flexDirection="column" gap="xs">
            <Text size="caption" weight="semibold" dimColor>{`NEEDS YOU · ${waiting.length}`}</Text>
            {waiting.map(entry => (
              <Box flexDirection="row" gap="sm" alignItems="flex-start" borderStyle="round" borderDimColor paddingX="sm" paddingY="xs">
                {icon(entry.kind)}
                {text(entry, true)}
                <Button key={entry.id} label="Open" variant="primary" onPress={() => jump($, entry)} />
              </Box>
            ))}
          </Box>
        )}
        {finished.length > 0 && (
          <Box flexDirection="column" gap="xs">
            <Text size="caption" weight="semibold" dimColor>{`FINISHED · ${finished.length}`}</Text>
            {finished.map(entry => (
              <Box flexDirection="row" gap="sm" alignItems="flex-start" paddingY="xs">
                {icon(entry.kind)}
                {text(entry, false)}
                <Button key={entry.id} label="Open" variant="secondary" onPress={() => jump($, entry)} />
              </Box>
            ))}
          </Box>
        )}
        {entries.length > 0 && (
          <Box flexDirection="row" gap="sm" alignItems="center">
            <Button key="clear" label="Clear all" onPress={() => dismiss($, entries)} />
            <Text size="footnote" dimColor>Rows clear when you reply.</Text>
          </Box>
        )}
      </Box>
    )
  })
}

// The open call a permission dialog is about: its own loop's, by its arguments first.
function askedBy(tool: string, agentId: string | undefined, input: string): Call | undefined {
  const own = [...local.calls.values()].filter(
    call => call.askedAt === 0 && call.tool === tool && call.agentId === agentId,
  )
  const call =
    own.find(one => one.isAsk && one.checked === input) ??
    own.find(one => one.checked === input) ??
    own.find(one => one.isAsk) ??
    own[0]
  // A subagent's dialog reaches a person only where tool.check saw someone to answer it.
  return call !== undefined && (call.agentId === undefined || call.mayAsk) ? call : undefined
}

// How the engine names an MCP server's tools: `mcp__<server>__`, each character outside [A-Za-z0-9_-] an
// underscore, and for a claude.ai connector its runs of underscores folded and its ends trimmed.
function toolPrefix(server: string): string {
  const name = server.replace(/[^\w-]/g, '_')
  return `mcp__${server.startsWith('claude.ai ') ? name.replace(/_+/g, '_').replace(/^_|_$/g, '') : name}__`
}

// Whether a call to the server of these tools is open.
function isCalling(prefix: string): boolean {
  return [...local.calls.values()].some(call => call.tool.startsWith(prefix))
}

// What the engine says the session is doing: `waiting` while a form or dialog is up, `busy` while a settings
// hook has filled the form in. Undefined where it does not say, as on engines before session.state, which pass
// `$.session.info` at load but lack it when called.
async function sessionStatus($: Engine): Promise<string | undefined> {
  try {
    return (await $.session.info()).state?.status
  } catch {
    return undefined
  }
}

function isAsking(): boolean {
  return (
    [...local.calls.values()].some(call => call.askedAt > 0) || [...local.forms.values()].some(form => form.isAsked)
  )
}

// Writes to this session's own entry run one at a time, in the order asked.
function enqueue(work: () => Promise<void>): Promise<void> {
  const run = local.writes.then(work)
  local.writes = run.catch(() => undefined)
  return run
}

async function readJson<T>($: Engine, path: string): Promise<T | undefined> {
  try {
    return JSON.parse(String(await $.fs.read(path))) as T
  } catch {
    return undefined
  }
}

// Every *.json under `sub`, read again only when its mtime moved.
async function listJson<T>($: Engine, sub: string): Promise<Map<string, T>> {
  const found = new Map<string, T>()
  let files
  try {
    files = await $.fs.list(`${local.dir}/${sub}`)
  } catch {
    return found
  }
  for (const file of files) {
    if (file.kind !== 'file' || !file.name.endsWith('.json')) continue
    const path = `${local.dir}/${sub}/${file.name}`
    const hit = local.cache.get(path)
    if (hit?.mtimeMs === file.mtimeMs) {
      found.set(file.name, hit.value as T)
      continue
    }
    const value = await readJson<T>($, path)
    if (value === undefined) continue
    local.cache.set(path, { mtimeMs: file.mtimeMs, value })
    found.set(file.name, value)
  }
  return found
}

async function loadEntries($: Engine): Promise<Entry[]> {
  const posted = await listJson<Entry>($, 'sessions')
  const dismissed = await listJson<{ at: number }>($, 'dismissed')
  const now = await $.clock.now()
  return [...posted]
    .filter(([name, entry]) => {
      const isDismissed = (dismissed.get(name)?.at ?? -1) >= entry.at
      return !entry.isCleared && !isDismissed && now - entry.at < MAX_AGE_MS
    })
    .map(([, entry]) => entry)
    .sort((a, b) => b.at - a.at)
}

async function poll($: Engine) {
  const entries = await loadEntries($)
  const shared = await readJson<Prefs>($, `${local.dir}/prefs.json`)
  const now = await $.clock.now()
  const current = await read($, inbox)
  // Redraw when the rows change or any row's age would read differently.
  const isSame =
    JSON.stringify(entries) === JSON.stringify(current.entries) &&
    entries.every(entry => metaOf(entry, now) === metaOf(entry, current.now))
  if (!isSame) await update($, inbox, () => ({ entries, now }))
  const mine = await read($, prefs)
  if (shared && (shared.isMuted !== mine.isMuted || shared.volume !== mine.volume)) {
    await update($, prefs, () => shared)
  }
  const newest = Math.max(0, ...entries.map(entry => entry.at))
  if (newest > local.lastSeenAt) {
    local.lastSeenAt = newest
    if (local.shouldAutoOpen) await $.ui.open({ id: PANE, title: PANE_TITLE })
  }
}

// Rows of sessions that were archived or deleted leave every inbox.
async function prune($: Engine) {
  const { entries } = await read($, inbox)
  for (const entry of entries) {
    if (entry.link === null || entry.id === local.id) continue
    const found = await ask($, entry.id)
    if (found === undefined) continue
    const isGone = found.isError ? /not found/i.test(found.text) : parseField(found.text, 'isArchived') === true
    if (isGone) await $.fs.write(`${local.dir}/dismissed/${entry.id}.json`, JSON.stringify({ at: entry.at }))
  }
}

// The desktop's record of a session, or undefined when it does not answer in time.
async function ask($: Engine, sessionId: string): Promise<{ isError: boolean; text: string } | undefined> {
  const stop = new AbortController()
  const found = await Promise.race([
    $.mcp.call('ccd_session_mgmt', 'get_session', { session_id: sessionId }).catch(() => undefined),
    $.clock.sleep(TITLE_WAIT_MS, { signal: stop.signal }).then(
      () => undefined,
      () => undefined,
    ),
  ])
  stop.abort()
  if (found === undefined) return undefined
  return { isError: found.isError, text: found.content.find(block => block.type === 'text')?.text ?? '' }
}

function parseField(text: string, field: string): unknown {
  try {
    return (JSON.parse(text) as Record<string, unknown>)[field]
  } catch {
    return undefined
  }
}

// The desktop's own title for this session, kept for posts that cannot wait for it.
async function refreshTitle($: Engine) {
  if (local.link === null) return
  const found = await ask($, 'self')
  const named = found === undefined || found.isError ? undefined : parseField(found.text, 'title')
  if (typeof named === 'string' && named !== '') await update($, title, () => named)
}

function play($: Engine, sound: Sound, volume: number) {
  void $.audio.play({ asset: SOUND[sound] }, { gain: volume / 100 }).catch((error: unknown) => {
    $.ui.log(`chime failed: ${String(error)}`, { to: 'debug' })
  })
}

async function chime($: Engine, sound: Sound) {
  const { isMuted, volume } = await read($, prefs)
  if (!isMuted) play($, sound, volume)
}

async function setPrefs($: Engine, change: (current: Prefs) => Prefs) {
  const changed = change(await read($, prefs))
  await $.fs.write(`${local.dir}/prefs.json`, JSON.stringify(changed))
  await update($, prefs, () => changed)
}

function ownPath(): string {
  return `${local.dir}/sessions/${local.id}.json`
}

async function post($: Engine, kind: EntryKind, durationMs: number, detail: string | null = null) {
  const entry: Entry = {
    id: local.id,
    title: (await read($, title)) || local.cwd.split('/').filter(Boolean).at(-1) || 'A session',
    cwd: local.cwd,
    kind,
    at: await $.clock.now(),
    durationMs,
    isCleared: false,
    link: local.link,
    detail,
  }
  await $.fs.write(ownPath(), JSON.stringify(entry))
  await poll($)
}

async function clearOwn($: Engine, onlyKind?: EntryKind, shouldPoll = true) {
  const entry = await readJson<Entry>($, ownPath())
  if (entry === undefined || entry.isCleared) return
  if (onlyKind !== undefined && entry.kind !== onlyKind) return
  await $.fs.write(ownPath(), JSON.stringify({ ...entry, isCleared: true }))
  if (shouldPoll) await poll($)
}

// Keeps the row's time, so no pane pops open again and a dismissal still holds.
async function restoreOwn($: Engine, detail: string | null) {
  const entry = await readJson<Entry>($, ownPath())
  if (entry?.kind !== 'error' || !entry.isCleared) return
  await $.fs.write(ownPath(), JSON.stringify({ ...entry, isCleared: false, detail }))
  await poll($)
}

async function dismiss($: Engine, entries: readonly Entry[]) {
  for (const entry of entries) {
    await $.fs.write(`${local.dir}/dismissed/${entry.id}.json`, JSON.stringify({ at: entry.at }))
  }
  await poll($)
}

// A dialog is up for the person: ping (once for a burst of them) and post the row.
async function needsYou($: Engine, detail: string) {
  const now = await $.clock.now()
  if (now - local.lastPingAt >= DEDUPE_MS) {
    local.lastPingAt = now
    await chime($, 'attention')
  }
  await enqueue(() => post($, 'input', 0, detail))
  // A new session is named only after its first prompt: put the name on the row once it lands.
  await refreshTitle($)
  await enqueue(() => retitleOwn($))
}

async function markAnswered($: Engine, toolUseId: string, durationMs: number | undefined) {
  const call = local.calls.get(toolUseId)
  if (call !== undefined && call.askedAt > 0) call.answeredAt = (await $.clock.now()) - (durationMs ?? 0)
}

// Keeps the row's time, so no pane pops open again and a dismissal still holds.
async function retitleOwn($: Engine) {
  const named = await read($, title)
  const entry = await readJson<Entry>($, ownPath())
  if (named === '' || entry === undefined || entry.isCleared || entry.title === named) return
  await $.fs.write(ownPath(), JSON.stringify({ ...entry, title: named }))
  await poll($)
}

async function jump($: Engine, entry: Entry) {
  await dismiss($, [entry])
  if (entry.link === null) {
    $.ui.toast(`${entry.title} runs in a terminal; switch to it there.`)
    return
  }
  const opened = await $.process.run(['open', entry.link], { cwd: '/' }).catch(() => undefined)
  if (opened?.exitCode !== 0) {
    $.ui.toast(`Couldn't switch to ${entry.title}. Open it from the sidebar.`)
  }
}

// What a waiting session wants, in the words its row shows.
function waitingOn(tool: string): string {
  if (tool === 'AskUserQuestion') return 'Has a question for you'
  if (tool === 'ExitPlanMode') return 'Has a plan for you to approve'
  if (tool === 'Bash') return 'Wants to run a command'
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) return 'Wants to edit files'
  if (tool === 'WebFetch' || tool === 'WebSearch') return 'Wants to go online'
  const mcp = /^mcp__.+?__(.+)$/.exec(tool)
  return `Wants to use ${mcp?.[1] ?? tool}`
}

// Why a turn failed, in the engine's own words ("You've hit your weekly limit · resets Dec 3 at 11pm").
function failureText(message = ''): string | null {
  const line = (message.split('\n')[0] ?? '').replace(/^API Error: /, '').trim()
  return line.length > REASON_CHARS ? `${line.slice(0, REASON_CHARS - 1)}…` : line || null
}

// The background work the last classic.Stop listed, less what a report since said is over, and the workflows
// this turn launched: what a turn that raised no Stop leaves running, in words.
function heldWork(): string {
  return countText([...local.lastTasks.values(), ...local.launched.map(one => one.type)])
}

// The ids of the work a hold set now waits for: what the last classic.Stop listed and what this turn launched since.
// None when a launch did not say its id, so no check can find that work gone.
function heldIdsNow(): Set<string> {
  const ids = local.launched.map(one => one.id)
  return ids.includes(undefined) ? new Set() : new Set([...local.lastTasks.keys(), ...(ids as string[])])
}

// "2 agents and 1 workflow", from the types of the tasks; '' for none.
function countText(types: string[]): string {
  const counts = new Map<string, number>()
  for (const type of types) {
    const name = type === 'subagent' ? 'agent' : type === 'workflow' ? type : 'task'
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return [...counts].map(([name, count]) => `${count} ${name}${count === 1 ? '' : 's'}`).join(' and ')
}

// Entries posted before 0.3.0 carry no detail.
function detailOf(entry: Entry): string {
  return entry.detail ?? (entry.kind === 'input' ? 'Needs your input' : 'Stopped on an error')
}

// The folder (unless the title already says it), the age and, where work was done, how long it ran.
function metaOf(entry: Entry, now: number): string {
  const folder = entry.cwd.split('/').filter(Boolean).at(-1)
  return [
    folder === entry.title ? undefined : folder,
    agoText(now - entry.at),
    entry.durationMs < 1000 ? undefined : `ran ${ranText(entry.durationMs)}`,
  ]
    .filter(part => part !== undefined)
    .join(' · ')
}

function svg(icon: { stroke: string; paths: string }): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${icon.stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icon.paths}</svg>`
}

function agoText(ms: number): string {
  if (ms < 60_000) return 'just now'
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`
  return `${Math.floor(ms / 3_600_000)}h ago`
}

function ranText(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
