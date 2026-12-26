// What the tests stand on: everything beneath the mod, in memory, and the turns of a session.
import { mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

export const HOME = '/Users/tester'
export const DIR = `${HOME}/.claude/session-chime`
export const MINE = `${DIR}/sessions/local_me.json`
// A terminal session's own row: no desktop link, so filed under its engine id.
export const CLI = `${DIR}/sessions/cli_abc.json`
export const START = 1_800_000_000_000

export const PANE = {
  plugin: 'session-chime',
  component: 'Pane',
  requestId: 'chime-inbox',
  props: {
    title: 'Sessions waiting',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

export type Agent = { id: string; status: 'running' | 'completed' }
export type Task = { id: string; type: string; status: string; description: string }
export type Session = { isError: boolean; text: string }
// The desktop app as its own tools answer for it; a test changes it as it goes.
export type App = {
  rows: {
    sessionId: string
    title?: string
    cwd?: string
    state?: string
    lastActivityAt?: string
    link?: string
    isArchived?: boolean
    isRunning?: boolean
    sideChat?: boolean
    nestedUnder?: string
    startedBy?: string
    parentSessionId?: string
    detached?: boolean
  }[]
  // Where the window shows this session.
  shownIn?: string
  // What it adds in words below its list, or gives in place of one.
  note?: string
  list?: Session
  // Does not answer at all.
  isDown?: boolean
  // Its tools are not connected yet: every call is refused at once.
  isAway?: boolean
  // How long it takes over each answer; it says what was so when it was asked.
  takesMs?: number
  // Sessions it gives no answer for.
  mute?: string[]
  // Sessions it answers for with an error, in these words.
  refused?: Record<string, string>
}

// Everything beneath the mod, in memory: files, sounds, agents, the desktop.
export function world(
  on: On,
  {
    agents = [] as Agent[],
    env = { HOME, CLAUDE_CODE_HOST_SESSION_ID: 'local_me' } as Record<string, string>,
    sessions = {} as Record<string, Session>,
    // Tools a settings hook beneath answers itself, so no dialog shows.
    denied = new Set<string>(),
    // What the desktop calls this session; a new one has no name until its first prompt.
    named = { title: 'Billing refactor' },
    // The views of this session that are open: none, as for most sessions at any time.
    surfaces = [] as string[],
    app = undefined as App | undefined,
    // How `open` exits.
    exit = { code: 0 },
    // Whether the engine refuses a pane, as where another plugin holds it.
    isPaneRefused = false,
  } = {},
) {
  const files = new Map<string, string>()
  const mtimes = new Map<string, number>()
  const played: string[] = []
  const opened: { argv: readonly string[]; cwd: string | undefined }[] = []
  const panes: string[] = []
  const toasts: string[] = []
  const commands: { name: string; immediate: boolean }[] = []
  const asked: string[] = []
  let tick = 0

  mock.env(on, env)
  const clock = mock.clock(on, { now: START })

  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'abc' }))
  on('session.surfaces', () => ({ value: surfaces as never }))
  on('session.attach', (_, e) => ({ clientId: e.clientId }))
  on('session.detach', (_, e) => ({ clientId: e.clientId }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
  on('classic.Stop', () => ({}))
  on('classic.StopFailure', () => ({}))
  on('classic.Elicitation', () => ({}))
  on('classic.ElicitationResult', () => ({}))
  on('classic.PostToolUse', () => ({}))
  on('classic.PostToolUseFailure', () => ({}))
  on('classic.UserPromptSubmit', () => ({}))
  on('classic.PermissionRequest', (_, e) =>
    denied.has(e.tool_name) ? { decision: { behavior: 'deny' as const, message: 'policy' } } : {},
  )
  on('command.register', (_, e) => {
    commands.push({ name: e.name, immediate: e.immediate === true })
    return { value: { command: e.name } }
  })
  on('ui.open', (_, e) => {
    panes.push(e.focus === true ? `${e.id}, focused` : e.id)
    return isPaneRefused ? { deny: 'another plugin holds it' } : { value: { isPlaced: true } }
  })
  on('ui.toast', (_, e) => {
    toasts.push(String(e.text))
    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('audio.play', (_, e) => {
    played.push(String(e.clip.asset))
    return { value: undefined }
  })
  on('agent.list', () => ({ value: agents as never }))
  const answer = (text: string, isError = false) => ({ value: { content: [{ type: 'text', text }], isError } })
  on('mcp.call', async (_, e) => {
    const id = String(e.args.session_id)
    const tools: Record<string, string[]> = { ccd_session_mgmt: ['list_sessions', 'get_session'], ccd_window: ['get_window_layout'] }
    if (tools[e.server]?.includes(e.tool) !== true) return { deny: `no tool ${e.tool} on ${e.server}` }
    asked.push(e.tool === 'get_session' ? `get_session ${id}` : e.tool)
    if (app !== undefined) {
      if (app.isAway === true) return { deny: 'MCP server "ccd_session_mgmt" is not connected' }
      if (app.refused?.[id] !== undefined) return answer(app.refused[id], true)
      if (app.isDown === true || app.mute?.includes(id) === true) await new Promise(() => {})
      const { rows: now } = app
      if (app.takesMs !== undefined) await clock.sleep(app.takesMs)
      if (e.tool === 'list_sessions') {
        if (app.list !== undefined) return answer(app.list.text, app.list.isError)
        const rows = now.filter(row => row.sessionId !== 'local_me' && row.isArchived !== true).slice(0, Number(e.args.limit))
        return answer((rows.length === 0 ? 'No other sessions found.' : JSON.stringify(rows, null, 2)) + (app.note ?? ''))
      }
      if (e.tool === 'get_window_layout') {
        if (app.shownIn === undefined) return answer('Window layout tools are turned off here.', true)
        return answer(JSON.stringify({ this_session: { session_id: 'local_me', shown_in: app.shownIn } }))
      }
      const row = now.find(one => one.sessionId === (id === 'self' ? 'local_me' : id))
      return row === undefined ? answer(`Session ${id} not found.`, true) : answer(JSON.stringify(row, null, 2))
    }
    const found =
      id === 'self'
        ? { isError: false, text: JSON.stringify({ title: named.title }) }
        : (sessions[id] ?? { isError: false, text: JSON.stringify({ isArchived: false }) })
    return answer(found.text, found.isError)
  })
  on('process.run', (_, e) => {
    opened.push({ argv: e.argv, cwd: e.init?.cwd })
    return { value: { exitCode: exit.code, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.read', (_, e) => {
    const text = files.get(e.path)
    return text === undefined ? { deny: `ENOENT: ${e.path}` } : { value: text }
  })
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    mtimes.set(e.path, clock.now() + ++tick / 1000)
    return { value: undefined }
  })
  on('fs.list', (_, e) => {
    const prefix = `${e.path}/`
    const paths = [...files.keys()].filter(
      path => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'),
    )
    if (paths.length === 0) return { deny: `ENOENT: ${e.path}` }
    return {
      value: paths.map(path => ({
        name: path.slice(prefix.length),
        kind: 'file' as const,
        size: 0,
        mtimeMs: mtimes.get(path) ?? 0,
        isLink: false,
      })),
    }
  })

  // A file as it was written `ago` ms before now.
  const put = (path: string, value: unknown, ago = 0) => {
    files.set(path, JSON.stringify(value))
    mtimes.set(path, clock.now() - ago + ++tick / 1000)
  }
  const json = (path: string) => {
    const text = files.get(path)
    return text === undefined ? undefined : JSON.parse(text)
  }

  return { clock, files, played, opened, panes, toasts, commands, asked, put, json }
}

// A promise the test settles when it chooses: a dialog the person has not answered yet.
export function held() {
  let release = () => {}
  const promise = new Promise<void>(resolve => (release = resolve))
  return { promise, release }
}

export const start = ($: Engine, isInteractive = false) =>
  $.session.start({ cwd: '/Users/tester/code/billing', surface: 'desktop', isInteractive })

export const prompt = (
  $: Engine,
  kind: 'composer' | 'sdk' | 'task-notification' | 'scheduled-trigger' = 'composer',
  extra: { text?: string; turnId?: string } = {},
) =>
  $.prompt.submit({
    text: extra.text ?? 'go',
    wait: false,
    origin: { kind } as never,
    ...(extra.turnId === undefined ? {} : { turnId: extra.turnId }),
  })

export const stop = ($: Engine, tasks: Task[] = []) =>
  $.classic.Stop({ stop_hook_active: false, background_tasks: tasks as never })

export const request = ($: Engine, tool: string) => $.classic.PermissionRequest({ tool_name: tool, tool_input: {} })

export const task = (id: string, type: string): Task => ({ id, type, status: 'running', description: id })

// A main-loop turn that takes `ms` of wall-clock time.
export async function turn(
  $: Engine,
  w: ReturnType<typeof world>,
  ms: number,
  extra: {
    reason?: 'answer' | 'aborted' | 'error' | 'refusal'
    agentId?: string
    tasks?: Task[]
    // The whole turn's length, where it began before the last `ms` (a long tool call inside it).
    durationMs?: number
  } = {},
) {
  await w.clock.advance(ms)
  const reason = extra.reason ?? 'answer'
  if (reason !== 'aborted' && extra.agentId === undefined) await stop($, extra.tasks)
  await $.turn.complete({
    answer: 'Done.',
    durationMs: extra.durationMs ?? ms,
    isAborted: reason === 'aborted',
    turnId: `t${ms}`,
    ...(reason === 'refusal' ? { reason, refusal: { category: null, explanation: null } } : { reason }),
    ...(extra.agentId === undefined ? {} : { agentId: extra.agentId }),
  } as never)
  await w.clock.settle()
}

// A model request of the main loop, after a tool call: it reads what the person typed over the turn.
export async function step($: Engine, turnId: string, index = 1) {
  for await (const chunk of $.turn.step({ turnId, index, model: 'claude-opus-5-5', messageCount: 4 })) void chunk
}

export const command = ($: Engine, args: string) =>
  $.command.run({
    command: 'chime',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
