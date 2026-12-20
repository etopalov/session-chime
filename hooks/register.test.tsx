import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const HOME = '/Users/tester'
const DIR = `${HOME}/.claude/session-chime`
const MINE = `${DIR}/sessions/local_me.json`
// A terminal session's own row: no desktop link, so filed under its engine id.
const CLI = `${DIR}/sessions/cli_abc.json`
const START = 1_800_000_000_000

const PANE = {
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

type Agent = { id: string; status: 'running' | 'completed' }
type Task = { id: string; type: string; status: string; description: string }
type Session = { isError: boolean; text: string }

// Everything beneath the mod, in memory: files, sounds, agents, the desktop.
function world(
  on: On,
  {
    agents = [] as Agent[],
    env = { HOME, CLAUDE_CODE_HOST_SESSION_ID: 'local_me' } as Record<string, string>,
    sessions = {} as Record<string, Session>,
    // Tools a settings hook beneath answers itself, so no dialog shows.
    denied = new Set<string>(),
    // What the desktop calls this session; a new one has no name until its first prompt.
    named = { title: 'Billing refactor' },
  } = {},
) {
  const files = new Map<string, string>()
  const mtimes = new Map<string, number>()
  const played: string[] = []
  const opened: { argv: readonly string[]; cwd: string | undefined }[] = []
  const panes: string[] = []
  const commands: { name: string; immediate: boolean }[] = []
  let tick = 0

  mock.env(on, env)
  const clock = mock.clock(on, { now: START })

  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'abc' }))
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
    panes.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('audio.play', (_, e) => {
    played.push(String(e.clip.asset))
    return { value: undefined }
  })
  on('agent.list', () => ({ value: agents as never }))
  on('mcp.call', (_, e) => {
    const id = String(e.args.session_id)
    const found =
      id === 'self'
        ? { isError: false, text: JSON.stringify({ title: named.title }) }
        : (sessions[id] ?? { isError: false, text: JSON.stringify({ isArchived: false }) })
    return { value: { content: [{ type: 'text', text: found.text }], isError: found.isError } }
  })
  on('process.run', (_, e) => {
    opened.push({ argv: e.argv, cwd: e.init?.cwd })
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.read', (_, e) => {
    const text = files.get(e.path)
    return text === undefined ? { deny: `ENOENT: ${e.path}` } : { value: text }
  })
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    mtimes.set(e.path, ++tick)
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

  const put = (path: string, value: unknown) => {
    files.set(path, JSON.stringify(value))
    mtimes.set(path, ++tick)
  }
  const json = (path: string) => {
    const text = files.get(path)
    return text === undefined ? undefined : JSON.parse(text)
  }

  return { clock, files, played, opened, panes, commands, put, json }
}

// A promise the test settles when it chooses: a dialog the person has not answered yet.
function held() {
  let release = () => {}
  const promise = new Promise<void>(resolve => (release = resolve))
  return { promise, release }
}

const start = ($: Engine, isInteractive = false) =>
  $.session.start({ cwd: '/Users/tester/code/billing', surface: 'desktop', isInteractive })

const prompt = (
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

const stop = ($: Engine, tasks: Task[] = []) =>
  $.classic.Stop({ stop_hook_active: false, background_tasks: tasks as never })

const request = ($: Engine, tool: string) => $.classic.PermissionRequest({ tool_name: tool, tool_input: {} })

const task = (id: string, type: string): Task => ({ id, type, status: 'running', description: id })

// A main-loop turn that takes `ms` of wall-clock time.
async function turn(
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
async function step($: Engine, turnId: string, index = 1) {
  for await (const chunk of $.turn.step({ turnId, index, model: 'claude-opus-5-5', messageCount: 4 })) void chunk
}

const command = ($: Engine, args: string) =>
  $.command.run({
    command: 'chime',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })

test('a long turn chimes and posts a done entry with a link back', async ($, on) => {
  const w = world(on)
  await start($)
  await w.clock.settle()
  await turn($, w, 60_000)

  expect(w.played).toEqual(['sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({
    id: 'local_me',
    title: 'Billing refactor',
    kind: 'done',
    durationMs: 60_000,
    isCleared: false,
    link: 'claude://claude.ai/epitaxy/local_me',
  })
  expect(w.panes).toEqual(['chime-inbox'])
  expect(w.commands).toEqual([{ name: 'chime', immediate: true }])
})

test('quick, interrupted and subagent turns stay quiet', async ($, on) => {
  const w = world(on)
  await start($)
  await turn($, w, 5_000)
  await prompt($)
  await turn($, w, 60_000, { reason: 'aborted' })
  await turn($, w, 60_000, { agentId: 'a1' })

  expect(w.played).toEqual([])
  expect(w.json(MINE)).toBeUndefined()
})

test('short wake-ups stay quiet, and each long turn chimes on its own', async ($, on) => {
  const w = world(on)
  await start($)
  await turn($, w, 60_000)
  // A monitor's events, its timeout and its re-arm: quick turns, nothing finished.
  await prompt($, 'task-notification')
  await turn($, w, 3_000, { tasks: [{ id: 'm1', type: 'monitor', status: 'running', description: 'CI' }] })
  await w.clock.advance(300_000)
  await prompt($, 'task-notification')
  await turn($, w, 3_000, { tasks: [{ id: 'm2', type: 'monitor', status: 'running', description: 'CI' }] })
  expect(w.played).toEqual(['sounds/done.wav'])

  // A /loop: the idle ten minutes between runs is no work; a long run is.
  await w.clock.advance(600_000)
  await prompt($, 'scheduled-trigger')
  await turn($, w, 5_000)
  expect(w.played).toEqual(['sounds/done.wav'])
  await w.clock.advance(600_000)
  await prompt($, 'scheduled-trigger')
  await turn($, w, 240_000)
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', durationMs: 240_000 })
})

test('a prompt queued behind a running turn chimes when it finishes', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($, 'composer', { text: 'build it' })
  await $.turn.start({ text: 'build it', turnId: 'a' })
  await w.clock.advance(10_000)
  await prompt($, 'composer', { text: 'then write the docs', turnId: 'a' })
  await turn($, w, 50_000)
  expect(w.played).toEqual(['sounds/done.wav'])

  // The queued prompt runs as its own turn: A's row clears while it works.
  await $.turn.start({ text: 'then write the docs', turnId: 'b' })
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ isCleared: true })
  await turn($, w, 600_000)
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/done.wav'])
})

test('running agents hold the chime until the session wakes and finishes', async ($, on) => {
  const agents: Agent[] = [{ id: 'a1', status: 'running' }]
  const w = world(on, { agents })
  await start($)
  await turn($, w, 60_000)
  expect(w.played).toEqual([])

  agents[0] = { id: 'a1', status: 'completed' }
  await w.clock.advance(30_000)
  await prompt($, 'task-notification')
  await turn($, w, 3_000)

  expect(w.played).toEqual(['sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', durationMs: 93_000 })
})

test('a background workflow holds the chime, and a long background shell chimes as it ends', async ($, on) => {
  const w = world(on)
  await start($)
  await turn($, w, 60_000, { tasks: [{ id: 'w1', type: 'workflow', status: 'running', description: 'review' }] })
  expect(w.played).toEqual([])

  await prompt($, 'task-notification')
  await turn($, w, 2_000)
  expect(w.played).toEqual(['sounds/done.wav'])

  // A build left running in the background: the turn that started it is over, and so is the build.
  await prompt($)
  await turn($, w, 20_000, { tasks: [{ id: 's1', type: 'shell', status: 'running', description: 'make' }] })
  await w.clock.advance(300_000)
  await prompt($, 'task-notification')
  await turn($, w, 2_000)
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/done.wav', 'sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ durationMs: 302_000 })
})

test('errors and refusals ping for attention', async ($, on) => {
  const w = world(on)
  await start($)
  await turn($, w, 40_000, { reason: 'error' })
  await prompt($)
  await turn($, w, 40_000, { reason: 'refusal' })

  expect(w.played).toEqual(['sounds/attention.wav', 'sounds/attention.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'error', detail: 'Stopped: the model declined' })
})

test('a failure pings however soon it came, in its own words, and once for a loop of them', async ($, on) => {
  const w = world(on)
  const fail = async (error: string, message: string) => {
    await $.turn.start({ text: 'go', turnId: 'f' })
    await $.classic.StopFailure({ error, last_assistant_message: message } as never)
    await turn($, w, 300, { reason: 'error' })
  }
  await start($)
  await prompt($)
  await fail('rate_limit', 'API Error: Request rejected (429)')
  expect(w.played).toEqual(['sounds/attention.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'error', detail: 'Stopped: Request rejected (429)', durationMs: 300 })

  // The session wakes itself and fails again: that is no news.
  await prompt($, 'task-notification')
  await fail('rate_limit', 'API Error: Request rejected (429)')
  expect(w.played).toHaveLength(1)

  await prompt($)
  await fail('rate_limit', "You've hit your session limit · resets 3pm\nSee /usage")
  expect(w.played).toHaveLength(2)
  expect(w.json(MINE)).toMatchObject({ detail: "Stopped: You've hit your session limit · resets 3pm" })
  await prompt($)
  await fail('server_error', "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)")
  expect(w.json(MINE)).toMatchObject({
    detail: "Stopped: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
  })
})

test('the person hears their answer while other work runs on, and then the end of it all, once', async ($, on) => {
  const w = world(on)
  const work = [task('w1', 'workflow'), task('s1', 'shell')]
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 60_000, { tasks: work })
  expect(w.played).toEqual(['sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({
    kind: 'done',
    detail: 'Answered, 1 workflow still running',
    durationMs: 60_000,
    isCleared: false,
  })

  // A quick answer needs no chime, and what the session starts by itself waits for the end.
  await prompt($)
  await $.turn.start({ text: 'how far is it?', turnId: 'b' })
  await turn($, w, 5_000, { tasks: work })
  for (const kind of ['task-notification', 'scheduled-trigger'] as const) {
    await prompt($, kind)
    await $.turn.start({ text: 'an agent is done', turnId: kind })
    await turn($, w, 90_000, { tasks: work })
  }
  expect(w.played).toHaveLength(1)

  // Typed over such a turn and read by its next step, the prompt is answered by it.
  await prompt($, 'task-notification')
  await $.turn.start({ text: 'an agent is done', turnId: 'd' })
  await prompt($, 'composer', { text: 'and the docs?', turnId: 'd' })
  await step($, 'd')
  await turn($, w, 20_000, { tasks: [...work, task('a1', 'subagent'), task('a2', 'subagent')] })
  expect(w.played).toHaveLength(2)
  expect(w.json(MINE)).toMatchObject({ detail: 'Answered, 1 workflow and 2 agents still running', durationMs: 20_000 })

  await prompt($, 'task-notification')
  await $.turn.start({ text: 'the workflow is done', turnId: 'e' })
  await turn($, w, 20_000)
  expect(w.played).toHaveLength(3)
  expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null, durationMs: 285_000 })
})

test('work that outlives a prompt that failed still chimes as it ends', async ($, on) => {
  const w = world(on)
  const fail = async () => {
    await $.turn.start({ text: 'go', turnId: 'f' })
    await $.classic.StopFailure({ error: 'rate_limit' } as never)
    await w.clock.advance(300)
    await $.turn.complete({ answer: '', durationMs: 300, isAborted: false, turnId: 'f', reason: 'error' } as never)
    await w.clock.settle()
  }
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 5_000, { tasks: [task('w1', 'workflow')] })
  await prompt($)
  await fail()
  expect(w.played).toEqual(['sounds/attention.wav'])

  await w.clock.advance(60_000)
  await prompt($, 'task-notification')
  await $.turn.start({ text: 'the workflow is done', turnId: 'b' })
  await turn($, w, 2_000)
  expect(w.played).toEqual(['sounds/attention.wav', 'sounds/done.wav'])

  // Its end failed too: the person who comes back later gets a quick answer, and no chime for the past.
  await prompt($)
  await $.turn.start({ text: 'and again', turnId: 'c' })
  await turn($, w, 5_000, { tasks: [task('w2', 'workflow')] })
  await prompt($, 'task-notification')
  await fail()
  expect(w.played).toHaveLength(3)
  await w.clock.advance(3_600_000)
  await prompt($)
  await $.turn.start({ text: 'still there?', turnId: 'd' })
  await turn($, w, 2_000)
  expect(w.played).toHaveLength(3)
})

test('a prompt that never ran does not make the next turn the person’s', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await prompt($, 'task-notification')
  await $.turn.start({ text: 'an agent is done', turnId: 'a' })
  await turn($, w, 60_000, { tasks: [task('w1', 'workflow')] })
  expect(w.played).toEqual([])
})

test('a permission dialog pings at once and clears once answered', async ($, on) => {
  const w = world(on)
  on('tool.call', async (_, e) => {
    // The engine puts the dialog to the person while the call runs; they take 40s.
    await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'rm -rf build' } })
    await w.clock.settle()
    expect(w.json(MINE)).toMatchObject({ kind: 'input', isCleared: false, detail: 'Wants to run a command' })
    await w.clock.advance(40_000)
    await $.classic.PostToolUse({
      tool_name: 'Bash',
      tool_input: {},
      tool_response: {},
      tool_use_id: e.tool_use_id,
      duration_ms: 1_000,
    })
    return { result: {} }
  })
  await start($)
  await $.tool.call({ tool: 'Bash', command: 'rm -rf build' })
  await w.clock.settle()

  expect(w.played).toEqual(['sounds/attention.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'input', isCleared: true })

  // The person was there 40s in: the 5s of work after it is a quick turn.
  await turn($, w, 5_000)
  expect(w.played).toEqual(['sounds/attention.wav'])
})

test('an approved command that runs long and fails still chimes when the turn ends', async ($, on) => {
  const w = world(on)
  on('tool.call', async (_, e) => {
    await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'npm run build' } })
    await w.clock.advance(20_000)
    await w.clock.advance(480_000)
    await $.classic.PostToolUseFailure({
      tool_name: 'Bash',
      tool_input: {},
      tool_use_id: e.tool_use_id,
      error: 'Exit code 1',
      duration_ms: 480_000,
    })
    return { result: 'Exit code 1', isError: true } as never
  })
  await start($)
  await $.turn.start({ text: 'build it', turnId: 'a' })
  await $.tool.call({ tool: 'Bash', command: 'npm run build' })
  await turn($, w, 10_000, { durationMs: 510_000 })

  expect(w.played).toEqual(['sounds/attention.wav', 'sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', durationMs: 490_000 })
})

test('another call ending leaves an open dialog in the inbox', async ($, on) => {
  const w = world(on)
  const dialog = held()
  on('tool.call', async (_, e) => {
    if (e.tool === 'Bash') {
      await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
      await dialog.promise
    }
    return { result: {} }
  })
  await start($)
  const asking = $.tool.call({ tool: 'Bash', command: 'deploy' })
  await w.clock.settle()
  await $.tool.call({ tool: 'Read', file_path: '/tmp/x' })
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'input', isCleared: false })

  dialog.release()
  await asking
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'input', isCleared: true })
})

test('a dialog is matched to its own call when two calls of one tool run together', async ($, on) => {
  const w = world(on)
  const first = held()
  const dialog = held()
  on('tool.call', async (_, e) => {
    const url = (e as { url?: string }).url
    if (url === 'https://b.example') {
      await $.classic.PermissionRequest({ tool_name: 'WebFetch', tool_input: { url, prompt: 'p' } })
      await dialog.promise
    } else {
      await first.promise
    }
    return { result: {} }
  })
  await start($)
  const a = $.tool.call({ tool: 'WebFetch', url: 'https://a.example', prompt: 'p' })
  const b = $.tool.call({ tool: 'WebFetch', url: 'https://b.example', prompt: 'p' })
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'input', isCleared: false })

  first.release()
  await a
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'input', isCleared: false })

  dialog.release()
  await b
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ isCleared: true })
})

test('a question pings once, however long the hooks before its dialog take', async ($, on) => {
  const w = world(on)
  on('tool.call', async (_, e) => {
    if (e.tool === 'AskUserQuestion') {
      await w.clock.advance(4_000)
      await $.classic.PermissionRequest({ tool_name: 'AskUserQuestion', tool_input: {} })
      await w.clock.settle()
    }
    return { result: {} }
  })
  await start($)
  await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as never)
  await w.clock.settle()

  expect(w.played).toEqual(['sounds/attention.wav'])
})

test('asks nobody sees, or a hook already settled, stay quiet', async ($, on) => {
  const w = world(on, { denied: new Set(['Write']) })
  on('tool.call', async (_, e) => {
    await $.classic.PermissionRequest({
      tool_name: String(e.tool),
      tool_input: {},
      ...(e.agentId === undefined ? {} : { agent_id: e.agentId }),
    })
    return { result: {} }
  })
  await start($)
  // A background agent's ask: tool.check finds no one to put it to.
  await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'bg1' })
  // A settings hook answered the request itself.
  await $.tool.call({ tool: 'Write', file_path: '/tmp/x', content: '' })
  // A dialog for a call that already ended.
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
  await w.clock.settle()

  expect(w.played).toEqual([])
  expect(w.json(MINE)).toBeUndefined()
})

test('a form pings and clears by the call it belongs to, unless a settings hook fills it in', async ($, on) => {
  const w = world(on)
  const call = held()
  const form = (mode: 'form' | 'url') =>
    $.classic.Elicitation({ mcp_server_name: 'my form', message: 'Which one?', mode })
  on('tool.call', async (_, e) => {
    await form(e.tool === 'mcp__my_form__open' ? 'url' : 'form')
    if (e.tool !== 'mcp__my_form__hooked') await call.promise
    return { result: {} }
  })
  await start($)
  await $.tool.call({ tool: 'mcp__my_form__hooked' } as never)
  await w.clock.advance(5_000)
  expect(w.played).toEqual([])

  const asking = $.tool.call({ tool: 'mcp__my_form__ask' } as never)
  await w.clock.advance(1_000)
  expect(w.played).toEqual(['sounds/attention.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'input', detail: 'Has a form for you to fill in', isCleared: false })
  await $.classic.ElicitationResult({ mcp_server_name: 'my form', mode: 'form', action: 'accept' })
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ isCleared: true })

  // What the server does with it is work again; and a second call of its may want a link opened.
  await w.clock.advance(5_000)
  const opening = $.tool.call({ tool: 'mcp__my_form__open' } as never)
  await w.clock.advance(1_000)
  expect(w.played).toHaveLength(2)
  expect(w.json(MINE)).toMatchObject({ detail: 'Wants you to open a link', isCleared: false })
  call.release()
  await Promise.all([asking, opening])
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ isCleared: true })
})

test('an answer leaves the row of a dialog that is still open', async ($, on) => {
  const w = world(on)
  const dialog = held()
  on('tool.call', async () => {
    await request($, 'Bash')
    await dialog.promise
    return { result: {} }
  })
  await start($)
  await prompt($)
  await $.turn.start({ text: 'deploy it in the background', turnId: 'a' })
  const asking = $.tool.call({ tool: 'Bash', command: 'deploy' })
  await turn($, w, 60_000, { tasks: [task('a1', 'subagent')] })
  expect(w.played).toEqual(['sounds/attention.wav', 'sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'input', detail: 'Wants to run a command', isCleared: false })

  dialog.release()
  await asking
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ isCleared: true })
})

test('only a prompt the person sends clears what this session posted', async ($, on) => {
  const w = world(on)
  await start($)
  await turn($, w, 60_000)
  await prompt($, 'task-notification')
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ isCleared: false })

  await prompt($)
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ isCleared: true })
})

test('a session that ends takes its open dialog out of the inbox', async ($, on) => {
  const w = world(on)
  const dialog = held()
  on('tool.call', async () => {
    await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
    await dialog.promise
    return { result: {} }
  })
  await start($)
  const asking = $.tool.call({ tool: 'Bash', command: 'deploy' })
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'input', isCleared: false })

  await $.session.end({ reason: 'other', sessionId: 's', resume: { id: 's' } } as never)
  expect(w.json(MINE)).toMatchObject({ isCleared: true })
  dialog.release()
  await asking
})

test('a row posted before the session has a name gets it once the name lands', async ($, on) => {
  const named = { title: '' }
  const w = world(on, { named })
  const dialog = held()
  on('tool.call', async () => {
    await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
    await dialog.promise
    return { result: {} }
  })
  await start($)
  await w.clock.settle()
  named.title = 'Billing refactor'
  const asking = $.tool.call({ tool: 'Bash', command: 'deploy' })
  await w.clock.settle()

  expect(w.json(MINE)).toMatchObject({ kind: 'input', title: 'Billing refactor' })
  dialog.release()
  await asking
})

test('a claude run from inside another session stays out of it', async ($, on) => {
  const w = world(on, { env: { HOME, CLAUDE_CODE_HOST_SESSION_ID: 'local_me', CLAUDECODE: '1' } })
  await start($)
  await turn($, w, 60_000)

  expect(w.played).toEqual([])
  expect(w.commands).toEqual([])
  expect(w.files.size).toBe(0)
})

test('a terminal session that inherited another session’s shell stays on, under its own id', async ($, on) => {
  const w = world(on, { env: { HOME, CLAUDE_CODE_HOST_SESSION_ID: 'local_parent', CLAUDECODE: '1' } })
  await start($, true)
  await turn($, w, 60_000)

  expect(w.played).toEqual(['sounds/done.wav'])
  const mine = [...w.files.keys()].find(path => path.includes('/sessions/'))
  expect(mine).toMatch(/\/sessions\/cli_abc\.json$/)
  expect(w.json(mine ?? '')).toMatchObject({ link: null })
})

test('/chime mute silences chimes but keeps the inbox', async ($, on) => {
  const w = world(on)
  await start($)
  await command($, 'mute')
  await turn($, w, 60_000)

  expect(w.json(`${DIR}/prefs.json`)).toEqual({ isMuted: true, volume: 100 })
  expect(w.played).toEqual([])
  expect(w.json(MINE)).toMatchObject({ kind: 'done' })

  await command($, 'unmute')
  await command($, 'volume 50')
  expect(w.json(`${DIR}/prefs.json`)).toEqual({ isMuted: false, volume: 50 })
})

test('archived and deleted sessions leave the inbox', async ($, on) => {
  const w = world(on, {
    sessions: {
      local_gone: { isError: true, text: 'Session local_gone not found.' },
      local_archived: { isError: false, text: JSON.stringify({ isArchived: true }) },
    },
  })
  for (const id of ['local_gone', 'local_archived', 'local_live']) {
    w.put(`${DIR}/sessions/${id}.json`, {
      id,
      title: id,
      cwd: '/',
      kind: 'done',
      at: START - 1_000,
      durationMs: 30_000,
      isCleared: false,
      link: `claude://claude.ai/epitaxy/${id}`,
    })
  }
  await start($)
  await w.clock.advance(60_000)

  expect(w.json(`${DIR}/dismissed/local_gone.json`)).toEqual({ at: START - 1_000 })
  expect(w.json(`${DIR}/dismissed/local_archived.json`)).toEqual({ at: START - 1_000 })
  expect(w.json(`${DIR}/dismissed/local_live.json`)).toBeUndefined()
})

test('the inbox lists other sessions, and a press switches to one', async ($, on) => {
  const w = world(on)
  w.put(`${DIR}/sessions/local_other.json`, {
    id: 'local_other',
    title: 'notes-app',
    cwd: '/Users/tester/code/notes-app',
    kind: 'done',
    at: START - 119_000,
    durationMs: 250_000,
    isCleared: false,
    link: 'claude://claude.ai/epitaxy/local_other',
    detail: null,
  })
  await start($)
  // An entry older than the session's start does not pop the pane open.
  expect(w.panes).toEqual([])

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /^FINISHED · 1$/ }))?.text).toBe('FINISHED · 1')
    expect((await ui.find({ type: 'Text', text: /^notes-app$/ }))?.text).toBe('notes-app')
    // The folder is left out when the title already says it.
    expect((await ui.find({ type: 'Text', text: /ago/ }))?.text).toBe('1m ago · ran 4m 10s')
    expect((await ui.find({ key: 'local_other' }))?.text).toBe('Open')
    await ui.unmount()
  }

  // Ages follow the clock exactly: one more second makes it two minutes.
  await w.clock.advance(2_000)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /ago/ }))?.text).toBe('2m ago · ran 4m 10s')
  await ui.press({ key: 'local_other' })

  expect(w.opened).toEqual([{ argv: ['open', 'claude://claude.ai/epitaxy/local_other'], cwd: '/' }])
  expect(w.json(`${DIR}/dismissed/local_other.json`)).toEqual({ at: START - 119_000 })
  expect((await ui.find({ type: 'Text', text: /all caught up/ }))?.text).toBe("You're all caught up")
  await ui.unmount()
})

test('a waiting session gets a card saying what it wants, above finished work', async ($, on) => {
  const w = world(on)
  const dialog = held()
  on('tool.call', async () => {
    await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'deploy' } })
    await dialog.promise
    return { result: {} }
  })
  w.put(`${DIR}/sessions/local_done.json`, {
    id: 'local_done',
    title: 'Fix flaky export test',
    cwd: '/Users/tester/code/api-server',
    kind: 'done',
    at: START - 600_000,
    durationMs: 168_000,
    isCleared: false,
    link: 'claude://claude.ai/epitaxy/local_done',
    detail: 'Answered, 1 workflow still running',
  })
  await start($)
  await w.clock.advance(5_000)
  const asking = $.tool.call({ tool: 'Bash', command: 'deploy' })
  await w.clock.settle()
  await command($, 'mute')

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /^NEEDS YOU/ }))?.text).toBe('NEEDS YOU · 1')
    expect((await ui.find({ type: 'Text', text: /^Wants to/ }))?.text).toBe('Wants to run a command')
    expect((await ui.find({ type: 'Text', text: /^FINISHED/ }))?.text).toBe('FINISHED · 1')
    expect((await ui.find({ type: 'Text', text: /api-server/ }))?.text).toBe('api-server · 10m ago · ran 2m 48s')
    expect((await ui.find({ type: 'Text', text: /^Answered/ }))?.text).toBe('Answered, 1 workflow still running')
    expect((await ui.find({ type: 'Text', text: /Chimes are off/ }))?.text).toContain('every session')
    expect((await ui.find({ key: 'mute' }))?.text).toBe('Unmute')
    // Icons on the desktop, glyphs in the terminal, which draws no Svg.
    const drawn = JSON.stringify(await ui.drawn())
    expect(drawn.includes('"Svg"')).toBe(surface === 'desktop')
    await ui.unmount()
  }
  dialog.release()
  await asking
})

const fails = async ($: Engine, w: ReturnType<typeof world>, message: string) => {
  await $.turn.start({ text: 'go', turnId: 'f' })
  await $.classic.StopFailure({ error: 'rate_limit', last_assistant_message: message } as never)
  await w.clock.advance(300)
  await $.turn.complete({ answer: '', durationMs: 300, isAborted: false, turnId: 'f', reason: 'error' } as never)
  await w.clock.settle()
}

test('what the app sends by itself is not the person coming back, and does not chime as an answer', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'go', turnId: 'a' })
  await turn($, w, 60_000)
  await prompt($, 'sdk')
  await $.turn.start({ text: 'a session you started is done', turnId: 'b' })
  await turn($, w, 2_000)
  expect(w.json(MINE)).toMatchObject({ kind: 'done', isCleared: false, durationMs: 60_000 })
  await prompt($, 'sdk')
  await $.turn.start({ text: 'the first task of a session another one started', turnId: 'c' })
  await turn($, w, 60_000, { tasks: [task('w1', 'workflow')] })
  expect(w.played).toHaveLength(1)
})

test('a stop row goes while the session works again, and returns without a ping if it fails again', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await fails($, w, "You've hit your weekly limit · resets Dec 3 at 11pm")
  const at = w.json(MINE).at
  expect(w.json(MINE)).toMatchObject({ kind: 'error', isCleared: false })
  await prompt($, 'sdk')
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'error', isCleared: true })
  await fails($, w, "You've hit your weekly limit · resets Dec 3 at 11pm")
  expect(w.json(MINE)).toMatchObject({ kind: 'error', isCleared: false, at })
  expect(w.played).toEqual(['sounds/attention.wav'])
  await prompt($, 'sdk')
  await $.turn.start({ text: 'continue', turnId: 'r' })
  await turn($, w, 5_000)
  expect(w.json(MINE)).toMatchObject({ kind: 'error', isCleared: true })
})

test('work stopped from the app does not make the next quick answers chime', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 60_000, { tasks: [task('w1', 'workflow')] })
  expect(w.played).toHaveLength(1)
  await w.clock.advance(600_000)
  for (const id of ['b', 'c']) {
    await prompt($)
    await $.turn.start({ text: 'quick one', turnId: id })
    await turn($, w, 1_000)
  }
  expect(w.played).toHaveLength(1)
})

test('work that ends right behind the answer gives one chime, not two', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 60_000, { tasks: [task('w1', 'workflow')] })
  await prompt($, 'task-notification')
  await $.turn.start({ text: 'the workflow is done', turnId: 'b' })
  await turn($, w, 40)
  expect(w.played).toEqual(['sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null })
})

// The engine's own words for background work that ended: both builds name the task by the id classic.Stop gave it.
const ended = (id: string) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`

test('a shell whose report failed does not make a later quick turn chime for the wait', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'run the tests in the background', turnId: 'a' })
  await turn($, w, 2_000, { tasks: [task('s1', 'shell')] })
  // The tests end 8 s later; the turn that would say so hits the usage limit.
  await w.clock.advance(8_000)
  await prompt($, 'task-notification', { text: ended('s1') })
  await fails($, w, "You've hit your session limit · resets 3pm")
  expect(w.played).toEqual(['sounds/attention.wav'])
  // Hours later the app goes on by itself, and answers at once.
  await w.clock.advance(3 * 3_600_000)
  await prompt($, 'sdk')
  await $.turn.start({ text: 'continue', turnId: 'r' })
  await turn($, w, 2_000)
  expect(w.played).toEqual(['sounds/attention.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'error' })
})

test('a shell that ends after a failed prompt still chimes as it ends, for its whole run', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'build it in the background', turnId: 'a' })
  await turn($, w, 2_000, { tasks: [task('s1', 'shell')] })
  await prompt($)
  await fails($, w, 'API Error: Repeated 529 Overloaded errors')
  await w.clock.advance(600_000)
  await prompt($, 'task-notification', { text: ended('s1') })
  await $.turn.start({ text: 'the build is done', turnId: 'b' })
  await turn($, w, 2_000)
  expect(w.played).toEqual(['sounds/attention.wav', 'sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done' })
  expect(w.json(MINE).durationMs).toBeGreaterThanOrEqual(600_000)
})

test('a session that fails again by itself shows why it stopped this time', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await fails($, w, 'API Error: Repeated 529 Overloaded errors. The API is at capacity')
  const at = w.json(MINE).at
  await w.clock.advance(3_600_000)
  await prompt($, 'sdk')
  await fails($, w, "You've hit your weekly limit · resets Dec 3 at 11pm")
  expect(w.played).toEqual(['sounds/attention.wav'])
  expect(w.json(MINE)).toMatchObject({
    kind: 'error',
    isCleared: false,
    at,
    detail: "Stopped: You've hit your weekly limit · resets Dec 3 at 11pm",
  })
})

test('work whose report failed does not hold the chime of later work for hours', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 2_000, { tasks: [task('w1', 'workflow')] })
  expect(w.played).toEqual([])
  // The workflow ends ten minutes later; the turn that would say so hits the usage limit.
  await w.clock.advance(600_000)
  await prompt($, 'task-notification', { text: ended('w1') })
  await fails($, w, "You've hit your session limit · resets 3pm")
  expect(w.played).toEqual(['sounds/attention.wav'])
  // Hours later the app goes on by itself and starts a short agent, which ends 5 s after.
  await w.clock.advance(3 * 3_600_000)
  await prompt($, 'sdk')
  await $.turn.start({ text: 'continue', turnId: 'r' })
  await turn($, w, 2_000, { tasks: [task('a1', 'subagent')] })
  await w.clock.advance(5_000)
  await prompt($, 'task-notification', { text: ended('a1') })
  await $.turn.start({ text: 'the agent is done', turnId: 'b' })
  await turn($, w, 1_000)
  expect(w.played).toEqual(['sounds/attention.wav'])
})

test('a failed report of one workflow still holds the chime for the other', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all, twice', turnId: 'a' })
  await turn($, w, 2_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')] })
  await w.clock.advance(600_000)
  await prompt($, 'task-notification', { text: ended('w1') })
  await fails($, w, 'API Error: Repeated 529 Overloaded errors')
  expect(w.played).toEqual(['sounds/attention.wav'])
  await w.clock.advance(600_000)
  await prompt($, 'task-notification', { text: ended('w2') })
  await $.turn.start({ text: 'both are done', turnId: 'b' })
  await turn($, w, 1_000)
  expect(w.played).toEqual(['sounds/attention.wav', 'sounds/done.wav'])
  expect(w.json(MINE).durationMs).toBeGreaterThanOrEqual(1_200_000)
})

// A background agent's report as it wakes the session: the engine's own words around the agent's.
const REPORT =
  '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n' +
  '<summary>Agent "review" finished</summary>\n' +
  '<note>The user can send it another message and resume it.</note>\n<result>agent ok</result>\n' +
  '<usage><subagent_tokens>15</subagent_tokens></usage>\n</task-notification>'

test('a reply taken into a running turn does not make a later wake-up the person’s', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await w.clock.advance(5_000)
  // Typed while the turn runs, and taken into it at its next tool call.
  await prompt($, 'composer', { text: 'ok', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('a1', 'subagent'), task('a2', 'subagent')] })
  expect(w.played).toEqual(['sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ detail: 'Answered, 2 agents still running', isCleared: false })

  // One agent is done: the session reads its report for a while, the other still runs. Nobody asked.
  await prompt($, 'task-notification', { text: REPORT })
  await $.turn.start({ text: REPORT, turnId: 'b' })
  await turn($, w, 30_000, { tasks: [task('a2', 'subagent')] })
  expect(w.played).toHaveLength(1)
  expect(w.json(MINE)).toMatchObject({ detail: 'Answered, 2 agents still running', isCleared: false })

  await prompt($, 'task-notification', { text: REPORT })
  await $.turn.start({ text: REPORT, turnId: 'c' })
  await turn($, w, 2_000)
  expect(w.played).toHaveLength(2)
  expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null })
})

test('a prompt queued behind a report from background work is still the person’s when it runs', async ($, on) => {
  const w = world(on)
  await start($, true)
  await prompt($, 'composer', { text: 'review it all' })
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await w.clock.advance(10_000)
  // Typed in the turn's last step: it waits to run as a turn of its own.
  await prompt($, 'composer', { text: 'and the docs?', turnId: 'a' })
  await turn($, w, 10_000, { tasks: [task('w2', 'workflow')], durationMs: 20_000 })
  expect(w.played).toEqual(['sounds/done.wav'])

  // A workflow that ended meanwhile is reported first, by a turn of the session's own.
  await prompt($, 'task-notification', { text: REPORT })
  await $.turn.start({ text: REPORT, turnId: 'b' })
  await turn($, w, 1_000, { tasks: [task('w2', 'workflow')] })
  expect(w.played).toHaveLength(1)

  // Then the person's prompt runs: they are back, and its answer chimes while the other workflow runs on.
  await $.turn.start({ text: 'and the docs?', turnId: 'c' })
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ isCleared: true })
  await turn($, w, 30_000, { tasks: [task('w2', 'workflow')] })
  expect(w.played).toHaveLength(2)
  expect(w.json(MINE)).toMatchObject({
    detail: 'Answered, 1 workflow still running',
    durationMs: 30_000,
    isCleared: false,
  })
})

test('terminal: a prompt typed in the last step of a session’s own turn gets a turn of its own', async ($, on) => {
  const w = world(on, { env: { HOME } })
  await start($, true)
  await prompt($, 'sdk', { text: 'review it all' })
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')] })
  expect(w.played).toEqual(['sounds/done.wav'])

  // A workflow is done: the session sums up its report at length, and the person types meanwhile.
  await prompt($, 'task-notification', { text: 'the first workflow is done' })
  await $.turn.start({ text: 'the first workflow is done', turnId: 'b' })
  await w.clock.advance(5_000)
  await prompt($, 'sdk', { text: 'and the docs?', turnId: 'b' })
  await turn($, w, 15_000, { tasks: [task('w2', 'workflow')], durationMs: 20_000 })
  expect(w.played).toHaveLength(1)

  // No step of that turn read the prompt: it runs now as a turn of its own, whose answer chimes.
  await $.turn.start({ text: 'and the docs?', turnId: 'c' })
  await turn($, w, 20_000, { tasks: [task('w2', 'workflow')] })
  expect(w.played).toHaveLength(2)
  expect(w.json(CLI)).toMatchObject({ detail: 'Answered, 1 workflow still running', durationMs: 20_000 })
})

test('terminal: a prompt typed as the session’s own turn runs a tool is read, and its answer chimes', async ($, on) => {
  const w = world(on, { env: { HOME } })
  on('tool.call', () => ({ result: {} }) as never)
  await start($, true)
  await prompt($, 'sdk', { text: 'review it all' })
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')] })
  expect(w.played).toEqual(['sounds/done.wav'])

  // A workflow is done: the session reads its report and a file; the person types while the file is read.
  await prompt($, 'task-notification', { text: 'the first workflow is done' })
  await $.turn.start({ text: 'the first workflow is done', turnId: 'b' })
  await w.clock.advance(5_000)
  await prompt($, 'sdk', { text: 'and the docs?', turnId: 'b' })
  await $.tool.call({ tool: 'Read', file_path: '/tmp/x' })
  await turn($, w, 15_000, { tasks: [task('w2', 'workflow')], durationMs: 20_000 })
  expect(w.played).toHaveLength(2)
  expect(w.json(CLI)).toMatchObject({ detail: 'Answered, 1 workflow still running', isCleared: false })
})

test('terminal: a subagent’s tool call does not read what the person typed over the main turn', async ($, on) => {
  const w = world(on, { env: { HOME } })
  on('tool.call', () => ({ result: {} }) as never)
  await start($, true)
  await prompt($, 'sdk', { text: 'review it all' })
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')] })
  expect(w.played).toEqual(['sounds/done.wav'])

  await prompt($, 'task-notification', { text: 'the first workflow is done' })
  await $.turn.start({ text: 'the first workflow is done', turnId: 'b' })
  await w.clock.advance(5_000)
  await prompt($, 'sdk', { text: 'and the docs?', turnId: 'b' })
  await $.tool.call({ tool: 'Read', file_path: '/tmp/x', agentId: 'sub1' } as never)
  await turn($, w, 15_000, { tasks: [task('w2', 'workflow')], durationMs: 20_000 })
  expect(w.played).toHaveLength(1)
})

// The engine raises prompt.change as the box changes; the kit's `$` carries it, though its type lists only the
// events a plugin may raise.
type BoxChange = { text: string; cursor: number; origin: { kind: string } }
const boxChanged = ($: Engine, text: string, kind: 'engine' | 'clear' | 'history') => {
  const box = $.prompt as unknown as { change: (e: BoxChange) => Promise<unknown> }
  return box.change({ text, cursor: text.length, origin: { kind } })
}

// The person can take what they queued back into the box, to edit it (the up arrow): then no step reads it.
test('terminal: a prompt taken back into the box is not read by the turn it was typed over', async ($, on) => {
  const w = world(on, { env: { HOME } })
  on('tool.call', () => ({ result: {} }) as never)
  on('prompt.change', (_, e) => ({ text: e.text }))
  await start($, true)
  await prompt($, 'sdk', { text: 'review it all' })
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')] })
  expect(w.played).toEqual(['sounds/done.wav'])

  await prompt($, 'task-notification', { text: 'the first workflow is done' })
  await $.turn.start({ text: 'the first workflow is done', turnId: 'b' })
  await w.clock.advance(5_000)
  await prompt($, 'sdk', { text: 'and the docs?', turnId: 'b' })
  await boxChanged($, 'and the docs?', 'engine')
  await $.tool.call({ tool: 'Read', file_path: '/tmp/x' })
  await turn($, w, 15_000, { tasks: [task('w2', 'workflow')], durationMs: 20_000 })
  expect(w.played).toEqual(['sounds/done.wav'])
})

// A box emptied by the submit, or holding something else, leaves the queued prompt to be read.
test('terminal: a box that does not hold the queued prompt leaves it to the turn’s next step', async ($, on) => {
  const w = world(on, { env: { HOME } })
  on('tool.call', () => ({ result: {} }) as never)
  on('prompt.change', (_, e) => ({ text: e.text }))
  await start($, true)
  await prompt($, 'sdk', { text: 'review it all' })
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')] })

  await prompt($, 'task-notification', { text: 'the first workflow is done' })
  await $.turn.start({ text: 'the first workflow is done', turnId: 'b' })
  await w.clock.advance(5_000)
  await boxChanged($, '', 'clear')
  await prompt($, 'sdk', { text: 'and the docs?', turnId: 'b' })
  await boxChanged($, 'and then the', 'history')
  await $.tool.call({ tool: 'Read', file_path: '/tmp/x' })
  await turn($, w, 15_000, { tasks: [task('w2', 'workflow')], durationMs: 20_000 })
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/done.wav'])
})

// A plugin's own tool call, such as a pane refreshing a file on a timer, is no step of the main turn.
const REFRESHER = {
  name: 'refresher',
  register(on: On) {
    on('command.run', { command: 'refresh' }, async $ => {
      await $.tool.call({ tool: 'Read', file_path: '/tmp/x' } as never)
      return { text: 'refreshed' }
    })
  },
}

test(
  'terminal: another plugin’s own tool call does not read what the person typed over the main turn',
  { plugins: [REFRESHER] },
  async ($, on) => {
    const w = world(on, { env: { HOME } })
    on('tool.call', () => ({ result: {} }) as never)
    await start($, true)
    await prompt($, 'sdk', { text: 'review it all' })
    await $.turn.start({ text: 'review it all', turnId: 'a' })
    await turn($, w, 20_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')] })
    expect(w.played).toEqual(['sounds/done.wav'])

    await prompt($, 'task-notification', { text: 'the first workflow is done' })
    await $.turn.start({ text: 'the first workflow is done', turnId: 'b' })
    await w.clock.advance(5_000)
    await prompt($, 'sdk', { text: 'and the docs?', turnId: 'b' })
    await $.command.run({
      command: 'refresh',
      args: '',
      origin: { kind: 'composer' },
      presentation: { isFullscreen: false, columns: 80 },
    })
    await turn($, w, 15_000, { tasks: [task('w2', 'workflow')], durationMs: 20_000 })
    expect(w.played).toHaveLength(1)

    // The prompt runs as a turn of its own, and its answer chimes.
    await $.turn.start({ text: 'and the docs?', turnId: 'c' })
    await turn($, w, 20_000, { tasks: [task('w2', 'workflow')] })
    expect(w.played).toHaveLength(2)
    expect(w.json(CLI)).toMatchObject({ detail: 'Answered, 1 workflow still running', durationMs: 20_000 })
  },
)

// Typed in the last step of the person's turn, a prompt waits; a report that waits too runs first, and its step after
// a tool call reads the prompt.
test('terminal: a prompt typed in the last step, read by a report turn run first, is answered by it', async ($, on) => {
  const w = world(on, { env: { HOME } })
  on('tool.call', () => ({ result: {} }) as never)
  await start($, true)
  await prompt($, 'sdk', { text: 'review it all' })
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await w.clock.advance(15_000)
  await prompt($, 'sdk', { text: 'and the docs?', turnId: 'a' })
  await turn($, w, 5_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')], durationMs: 20_000 })
  expect(w.played).toEqual(['sounds/done.wav'])

  await prompt($, 'task-notification', { text: ended('w1') })
  await $.turn.start({ text: ended('w1'), turnId: 'b' })
  await $.tool.call({ tool: 'Read', file_path: '/tmp/x' })
  await turn($, w, 20_000, { tasks: [task('w2', 'workflow')] })
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/done.wav'])
  expect(w.json(CLI)).toMatchObject({ detail: 'Answered, 1 workflow still running', isCleared: false })
})

// The same report with no tool call does not read it: the prompt runs as a turn of its own after it.
test('terminal: a prompt typed in the last step waits past a report turn with no tool call', async ($, on) => {
  const w = world(on, { env: { HOME } })
  on('tool.call', () => ({ result: {} }) as never)
  await start($, true)
  await prompt($, 'sdk', { text: 'review it all' })
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await w.clock.advance(15_000)
  await prompt($, 'sdk', { text: 'and the docs?', turnId: 'a' })
  await turn($, w, 5_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')], durationMs: 20_000 })
  expect(w.played).toEqual(['sounds/done.wav'])

  await prompt($, 'task-notification', { text: ended('w1') })
  await $.turn.start({ text: ended('w1'), turnId: 'b' })
  await turn($, w, 20_000, { tasks: [task('w2', 'workflow')] })
  expect(w.played).toEqual(['sounds/done.wav'])

  await $.turn.start({ text: 'and the docs?', turnId: 'c' })
  await turn($, w, 20_000, { tasks: [task('w2', 'workflow')] })
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/done.wav'])
  expect(w.json(CLI)).toMatchObject({ detail: 'Answered, 1 workflow still running', durationMs: 20_000 })
})

// Another host (an editor's extension, an SDK app) hands a prompt over as the turn's next step reads it, after the
// tool call before that step.
test('another host: a prompt handed to the session’s own turn for its last step is answered by it', async ($, on) => {
  const w = world(on, { env: { HOME } })
  on('tool.call', () => ({ result: {} }) as never)
  await start($)
  await prompt($, 'sdk', { text: 'review it all' })
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')] })
  expect(w.played).toEqual(['sounds/done.wav'])

  await prompt($, 'task-notification', { text: 'the first workflow is done' })
  await $.turn.start({ text: 'the first workflow is done', turnId: 'b' })
  await w.clock.advance(5_000)
  await $.tool.call({ tool: 'Read', file_path: '/tmp/x' })
  await prompt($, 'sdk', { text: 'and the docs?', turnId: 'b' })
  await turn($, w, 15_000, { tasks: [task('w2', 'workflow')], durationMs: 20_000 })
  expect(w.played).toHaveLength(2)
  expect(w.json(CLI)).toMatchObject({ detail: 'Answered, 1 workflow still running', isCleared: false })
})

test('a workflow that runs on after the person stops a later prompt still chimes as it ends', async ($, on) => {
  const w = world(on)
  await start($, true)
  await prompt($)
  await $.turn.start({ text: 'deploy it in the background', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow')] })
  expect(w.played).toEqual(['sounds/done.wav'])

  // The person asks something else and stops it with Esc: no Stop reports the workflow, which runs on.
  await prompt($)
  await $.turn.start({ text: 'and the docs?', turnId: 'b' })
  await turn($, w, 5_000, { reason: 'aborted' })

  // It ends half a minute later: its report chimes for the time since the person was last here.
  await w.clock.advance(30_000)
  await prompt($, 'task-notification')
  await $.turn.start({ text: 'the workflow is done', turnId: 'c' })
  await turn($, w, 2_000)
  expect(w.played).toHaveLength(2)
  expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null, durationMs: 32_000 })
})

test('work stopped from the app is not counted into new work the person starts next', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 18_000, { tasks: [task('w1', 'workflow')] })
  expect(w.played).toEqual(['sounds/done.wav'])

  // The person stops the workflow from the app, so no report comes; later they start an 8 s workflow.
  await w.clock.advance(28_000)
  await prompt($)
  await $.turn.start({ text: 'run the quick check', turnId: 'b' })
  await turn($, w, 1_000, { tasks: [task('w2', 'workflow')] })
  await w.clock.advance(8_000)
  await prompt($, 'task-notification')
  await $.turn.start({ text: 'the check is done', turnId: 'c' })
  await turn($, w, 1_000)
  expect(w.played).toHaveLength(1)

  // Work started while held work still runs is one stretch with it, to the end of it all.
  await prompt($)
  await $.turn.start({ text: 'review it all again', turnId: 'd' })
  await turn($, w, 18_000, { tasks: [task('w3', 'workflow')] })
  await w.clock.advance(10_000)
  await prompt($)
  await $.turn.start({ text: 'and a quick check', turnId: 'e' })
  await turn($, w, 1_000, { tasks: [task('w3', 'workflow'), task('w4', 'workflow')] })
  await w.clock.advance(8_000)
  await prompt($, 'task-notification')
  await $.turn.start({ text: 'the check is done', turnId: 'f' })
  await turn($, w, 1_000, { tasks: [task('w3', 'workflow')] })
  await w.clock.advance(20_000)
  await prompt($, 'task-notification')
  await $.turn.start({ text: 'the review is done', turnId: 'g' })
  await turn($, w, 1_000)
  expect(w.played).toHaveLength(3)
  expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null, durationMs: 59_000 })
})

// A workflow the model launched in a turn whose next request failed: no classic.Stop lists it, and agent.list has
// no row.
const launchesAndFails = async ($: Engine, w: ReturnType<typeof world>, launch: Record<string, unknown> = {}) => {
  await $.turn.start({ text: 'review it all', turnId: 'f' })
  await $.tool.call({ tool: 'Workflow', script: 'phase("One")', ...launch } as never)
  await w.clock.advance(80)
  await $.classic.StopFailure({
    error: 'rate_limit',
    last_assistant_message: 'API Error: Request rejected (429)',
  } as never)
  await $.turn.complete({ answer: '', durationMs: 80, isAborted: false, turnId: 'f', reason: 'error' } as never)
  await w.clock.settle()
}

test('a workflow launched in a turn that then failed chimes as it ends, for the whole stretch', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: { status: 'async_launched', taskId: 'w1' } }) as never)
  await start($)
  await prompt($)
  await launchesAndFails($, w)
  expect(w.played).toEqual(['sounds/attention.wav'])
  await w.clock.advance(20_000)
  await prompt($, 'task-notification', { text: ended('w1') })
  await $.turn.start({ text: 'the workflow is done', turnId: 'b' })
  await turn($, w, 20)
  expect(w.played).toEqual(['sounds/attention.wav', 'sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null, durationMs: 20_100 })
})

for (const [name, launch] of [
  ['a launch the engine refused', { fail: true }],
  ['a subagent’s launch', { agentId: 'sub1' }],
] as const) {
  test(`${name} holds nothing when the turn fails`, async ($, on) => {
    const w = world(on)
    on('tool.call', (_, e) =>
      (e as { fail?: boolean }).fail === true
        ? ({ isError: true, text: 'Workflow failed to start', result: 'Workflow failed to start' } as never)
        : ({ result: { status: 'async_launched', taskId: 'w1' } } as never),
    )
    await start($)
    await prompt($)
    await launchesAndFails($, w, launch)
    await w.clock.advance(20_000)
    await prompt($, 'task-notification', { text: ended('a9') })
    await $.turn.start({ text: 'something else is done', turnId: 'b' })
    await turn($, w, 20)
    expect(w.played).toEqual(['sounds/attention.wav'])
  })
}

test('terminal: an sdk prompt is the person coming back, and hears its answer while work runs on', async ($, on) => {
  const w = world(on, { env: { HOME } })
  const mine = `${DIR}/sessions/cli_abc.json`
  await start($)
  await prompt($, 'sdk')
  await $.turn.start({ text: 'go', turnId: 'a' })
  await turn($, w, 60_000)
  expect(w.json(mine)).toMatchObject({ kind: 'done', isCleared: false, link: null })
  await prompt($, 'sdk')
  await w.clock.settle()
  expect(w.json(mine)).toMatchObject({ isCleared: true })
  await $.turn.start({ text: 'review it all', turnId: 'b' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow')] })
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/done.wav'])
  expect(w.json(mine)).toMatchObject({ detail: 'Answered, 1 workflow still running', isCleared: false })
})

// R-B: two calls to one server run side by side; the first puts up a form, the second is quick.
test('a form pings when another call to its server runs beside it', async ($, on) => {
  const w = world(on)
  const gate = held()
  const elicited = held()
  const answer = held()
  const peekGate = held()
  on('tool.call', async (_, e) => {
    if (e.tool === 'mcp__srv__ask') {
      await gate.promise
      await $.classic.Elicitation({ mcp_server_name: 'srv', message: 'Which one?', mode: 'form' })
      elicited.release()
      await answer.promise
    } else {
      await peekGate.promise
    }
    return { result: {} }
  })
  await start($)
  const asking = $.tool.call({ tool: 'mcp__srv__ask' } as never)
  const peeking = $.tool.call({ tool: 'mcp__srv__peek' } as never)
  gate.release()
  await elicited.promise
  peekGate.release()
  await peeking
  await w.clock.advance(1_000)
  expect(w.played).toEqual(['sounds/attention.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'input', detail: 'Has a form for you to fill in', isCleared: false })
  answer.release()
  await asking
})

// R-C: two forms from one server's two calls: the first answered, the second still up.
test('answering one form of a server leaves the row of its other open form', async ($, on) => {
  const w = world(on)
  const first = held()
  const second = held()
  on('tool.call', async (_, e) => {
    await $.classic.Elicitation({ mcp_server_name: 'srv', message: 'Which one?', mode: 'form' })
    await (e.tool === 'mcp__srv__one' ? first.promise : second.promise)
    return { result: {} }
  })
  await start($)
  const one = $.tool.call({ tool: 'mcp__srv__one' } as never)
  const two = $.tool.call({ tool: 'mcp__srv__two' } as never)
  await w.clock.advance(1_000)
  expect(w.played).toEqual(['sounds/attention.wav'])
  // The person fills in the first form; its call goes on working.
  await $.classic.ElicitationResult({ mcp_server_name: 'srv', mode: 'form', action: 'accept' })
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'input', isCleared: false })
  first.release()
  second.release()
  await Promise.all([one, two])
})

// The other call outlives the settle time but ends before the person answers: the form is still up.
test('a form stays in the inbox after another call to its server ends', async ($, on) => {
  const w = world(on)
  const gate = held()
  const elicited = held()
  const answer = held()
  const peekGate = held()
  on('tool.call', async (_, e) => {
    if (e.tool === 'mcp__srv__ask') {
      await gate.promise
      await $.classic.Elicitation({ mcp_server_name: 'srv', message: 'Which one?', mode: 'form' })
      elicited.release()
      await answer.promise
    } else {
      await peekGate.promise
    }
    return { result: {} }
  })
  await start($)
  const asking = $.tool.call({ tool: 'mcp__srv__ask' } as never)
  const peeking = $.tool.call({ tool: 'mcp__srv__peek' } as never)
  gate.release()
  await elicited.promise
  await w.clock.advance(1_000)
  expect(w.played).toEqual(['sounds/attention.wav'])
  peekGate.release()
  await peeking
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'input', detail: 'Has a form for you to fill in', isCleared: false })
  await $.classic.ElicitationResult({ mcp_server_name: 'srv', mode: 'form', action: 'accept' })
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ isCleared: true })
  answer.release()
  await asking
})

// R-D: a claude.ai connector whose name has a run of separators: the engine folds them in its tool names.
test('a claude.ai connector form pings', async ($, on) => {
  const w = world(on)
  const answer = held()
  on('tool.call', async () => {
    await $.classic.Elicitation({ mcp_server_name: 'claude.ai Foo (Beta)', message: 'Which one?', mode: 'form' })
    await answer.promise
    return { result: {} }
  })
  await start($)
  const asking = $.tool.call({ tool: 'mcp__claude_ai_Foo_Beta__ask' } as never)
  await w.clock.advance(1_000)
  expect(w.played).toEqual(['sounds/attention.wav'])
  answer.release()
  await asking
})

// R-E: the session keeps failing on its own, for another reason now: the row that comes back says the new one.
test('a stop row that comes back says why the session stopped this time', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await fails($, w, 'API Error: Request rejected (429) · Usage limit reached')
  expect(w.json(MINE)).toMatchObject({
    kind: 'error',
    detail: 'Stopped: Request rejected (429) · Usage limit reached',
  })
  await prompt($, 'task-notification')
  await fails($, w, "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)")
  expect(w.played).toEqual(['sounds/attention.wav'])
  expect(w.json(MINE)).toMatchObject({
    kind: 'error',
    isCleared: false,
    detail: "Stopped: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
  })
})

// A form a settings hook fills in: engines with session.state say the session is busy, not waiting.

function answerInfo(on: On, state: { status?: string; waitingFor?: string } | undefined) {
  const box = { state }
  on('session.info' as never, (() => ({
    value: { transcriptPath: '/tmp/t.jsonl', ...(box.state === undefined ? {} : { state: box.state }) },
  })) as never)
  return box
}

test('a form a settings hook filled in stays quiet where the engine says the session is busy', async ($, on) => {
  // Only engines with session.state have state on $.session.info(); the older kit refuses a session.info hook.
  if (typeof ($.session as unknown as { state?: unknown }).state !== 'function') return
  const w = world(on)
  answerInfo(on, { status: 'busy' })
  const work = held()
  on('tool.call', async () => {
    await $.classic.Elicitation({ mcp_server_name: 'form', message: 'Which one?', mode: 'form' })
    await work.promise
    return { result: {} }
  })
  await start($)
  const calling = $.tool.call({ tool: 'mcp__form__ask' } as never)
  await w.clock.advance(5_000)
  await w.clock.settle()
  expect(w.played).toEqual([])
  expect(w.json(MINE)).toBeUndefined()
  work.release()
  await calling
})

test('a form shown to the person pings where the engine says the session waits', async ($, on) => {
  // Only engines with session.state have state on $.session.info(); the older kit refuses a session.info hook.
  if (typeof ($.session as unknown as { state?: unknown }).state !== 'function') return
  const w = world(on)
  const box = answerInfo(on, { status: 'busy' })
  const answer = held()
  on('tool.call', async () => {
    await $.classic.Elicitation({ mcp_server_name: 'form', message: 'Which one?', mode: 'form' })
    box.state = { status: 'waiting', waitingFor: 'input needed' }
    await answer.promise
    return { result: {} }
  })
  await start($)
  const asking = $.tool.call({ tool: 'mcp__form__ask' } as never)
  await w.clock.advance(1_000)
  await w.clock.settle()
  expect(w.played).toEqual(['sounds/attention.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'input', detail: 'Has a form for you to fill in', isCleared: false })
  answer.release()
  await asking
})

test('a form shown to the person pings where the engine has said nothing of its state', async ($, on) => {
  // Only engines with session.state have state on $.session.info(); the older kit refuses a session.info hook.
  if (typeof ($.session as unknown as { state?: unknown }).state !== 'function') return
  const w = world(on)
  answerInfo(on, undefined)
  const answer = held()
  on('tool.call', async () => {
    await $.classic.Elicitation({ mcp_server_name: 'form', message: 'Which one?', mode: 'form' })
    await answer.promise
    return { result: {} }
  })
  await start($)
  const asking = $.tool.call({ tool: 'mcp__form__ask' } as never)
  await w.clock.advance(1_000)
  await w.clock.settle()
  expect(w.played).toEqual(['sounds/attention.wav'])
  answer.release()
  await asking
})

// A hook fills in a form while an older call to its server is open.
test('a hook-filled form stays quiet beside an older call to its server, where the engine says busy', async ($, on) => {
  if (typeof ($.session as unknown as { state?: unknown }).state !== 'function') return
  const w = world(on)
  answerInfo(on, { status: 'busy' })
  const peek = held()
  const peekOpen = held()
  on('tool.call', async (_, e) => {
    if (e.tool === 'mcp__form__peek') {
      peekOpen.release()
      await peek.promise
    } else {
      await $.classic.Elicitation({ mcp_server_name: 'form', message: 'Which one?', mode: 'form' })
    }
    return { result: {} }
  })
  await start($)
  const peeking = $.tool.call({ tool: 'mcp__form__peek' } as never)
  await peekOpen.promise
  await $.tool.call({ tool: 'mcp__form__hooked' } as never)
  await w.clock.advance(1_000)
  await w.clock.settle()
  expect(w.played).toEqual([])
  peek.release()
  await peeking
})

// The same, where the form is shown: the engine says it waits, and the person hears it.
test('a shown form pings beside an older call to its server, where the engine says waiting', async ($, on) => {
  if (typeof ($.session as unknown as { state?: unknown }).state !== 'function') return
  const w = world(on)
  answerInfo(on, { status: 'waiting', waitingFor: 'form' })
  const peek = held()
  const peekOpen = held()
  const answer = held()
  on('tool.call', async (_, e) => {
    if (e.tool === 'mcp__form__peek') {
      peekOpen.release()
      await peek.promise
    } else {
      await $.classic.Elicitation({ mcp_server_name: 'form', message: 'Which one?', mode: 'form' })
      await answer.promise
    }
    return { result: {} }
  })
  await start($)
  const peeking = $.tool.call({ tool: 'mcp__form__peek' } as never)
  await peekOpen.promise
  const asking = $.tool.call({ tool: 'mcp__form__ask' } as never)
  await w.clock.advance(1_000)
  await w.clock.settle()
  expect(w.played).toEqual(['sounds/attention.wav'])
  answer.release()
  await asking
  peek.release()
  await peeking
})

// ---- Regression tests for the five bugs a recheck of the merged fixes found (stops, failures, isMeta). ----

// Workflows a stop or a failure leaves behind are held by their task id, so a stop that ended them ends the hold.

// The app's stop ends the turn and the background workflows with it, the one this turn launched included; no
// Stop and no report ever comes for that workflow (2.1.347 and 2.1.319 alike).
test('a workflow the stop ended is not counted into the next work the person starts', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: { status: 'async_launched', taskId: 'w1' } }) as never)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await $.tool.call({ tool: 'Workflow', script: 'phase("One")' } as never)
  await turn($, w, 5_000, { reason: 'aborted' })
  // Half a minute later the person starts an 8 s background agent.
  await w.clock.advance(30_000)
  await prompt($)
  await $.turn.start({ text: 'run the quick check', turnId: 'b' })
  await turn($, w, 1_000, { tasks: [task('a1', 'subagent')] })
  await w.clock.advance(8_000)
  await prompt($, 'task-notification', { text: ended('a1') })
  await $.turn.start({ text: 'the check is done', turnId: 'c' })
  await turn($, w, 1_000)
  expect(w.played).toEqual([])
})

// In a terminal, Esc leaves it running: the next Stop still lists it, and its end chimes for the time since the Esc.
test('a workflow that runs on after the person stops the prompt that launched it chimes as it ends', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: { status: 'async_launched', taskId: 'w1' } }) as never)
  await start($, true)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await $.tool.call({ tool: 'Workflow', script: 'phase("One")' } as never)
  await turn($, w, 5_000, { reason: 'aborted' })
  await w.clock.advance(10_000)
  await prompt($)
  await $.turn.start({ text: 'how is it going?', turnId: 'b' })
  await turn($, w, 1_000, { tasks: [task('w1', 'workflow')] })
  await w.clock.advance(20_000)
  await prompt($, 'task-notification', { text: ended('w1') })
  await $.turn.start({ text: 'the workflow is done', turnId: 'c' })
  await turn($, w, 1_000)
  expect(w.played).toEqual(['sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null, durationMs: 32_000 })
})

// A workflow launched in a turn that failed, then stopped from the app: no report comes for it.
test('a workflow from a failed turn stopped from the app does not hold the session’s next work', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: { status: 'async_launched', taskId: 'w1' } }) as never)
  await start($)
  await prompt($)
  await launchesAndFails($, w)
  expect(w.played).toEqual(['sounds/attention.wav'])
  // A minute later the app's own follow-up starts an 8 s background agent.
  await w.clock.advance(60_000)
  await prompt($, 'sdk')
  await $.turn.start({ text: 'carry on', turnId: 'b' })
  await turn($, w, 1_000, { tasks: [task('a1', 'subagent')] })
  await w.clock.advance(8_000)
  await prompt($, 'task-notification', { text: ended('a1') })
  await $.turn.start({ text: 'the agent is done', turnId: 'c' })
  await turn($, w, 1_000)
  expect(w.played).toEqual(['sounds/attention.wav'])
})

// The same while that workflow still runs: the follow-up's Stop lists it, and its end chimes for the whole stretch.
test('a workflow from a failed turn that runs on still holds the session’s next work', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: { status: 'async_launched', taskId: 'w1' } }) as never)
  await start($)
  await prompt($)
  await launchesAndFails($, w)
  await w.clock.advance(10_000)
  await prompt($, 'sdk')
  await $.turn.start({ text: 'carry on', turnId: 'b' })
  await turn($, w, 1_000, { tasks: [task('w1', 'workflow'), task('a1', 'subagent')] })
  await w.clock.advance(8_000)
  await prompt($, 'task-notification', { text: ended('a1') })
  await $.turn.start({ text: 'the agent is done', turnId: 'c' })
  await turn($, w, 1_000, { tasks: [task('w1', 'workflow')] })
  await w.clock.advance(10_000)
  await prompt($, 'task-notification', { text: ended('w1') })
  await $.turn.start({ text: 'the workflow is done', turnId: 'd' })
  await turn($, w, 1_000)
  expect(w.played).toEqual(['sounds/attention.wav', 'sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null, durationMs: 31_080 })
})


// Esc, or the desktop app's stop, on the very turn that launched a workflow: no classic.Stop lists it.
const launchesAndStops = async ($: Engine, w: ReturnType<typeof world>) => {
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await $.tool.call({ tool: 'Workflow', script: 'phase("One")' } as never)
  await turn($, w, 8_000, { reason: 'aborted' })
}

test('a workflow stopped along with the turn that launched it is not counted into the next work', async ($, on) => {
  const w = world(on)
  let launches = 0
  on('tool.call', () => ({ result: { status: 'async_launched', taskId: `w${++launches}` } }) as never)
  await start($)
  // The desktop app's stop ends the workflow too, and no report of it comes.
  await launchesAndStops($, w)
  await w.clock.advance(25_000)
  await prompt($)
  await $.turn.start({ text: 'run the quick check', turnId: 'b' })
  await $.tool.call({ tool: 'Workflow', script: 'phase("Two")' } as never)
  await turn($, w, 200, { tasks: [task('w2', 'workflow')] })
  await w.clock.advance(8_000)
  await prompt($, 'task-notification', { text: ended('w2') })
  await $.turn.start({ text: 'the check is done', turnId: 'c' })
  await turn($, w, 100)
  expect(w.played).toEqual([])
})

test('a workflow running on past Esc on the turn that launched it holds the chime, beside new work', async ($, on) => {
  const w = world(on)
  let launches = 0
  on('tool.call', () => ({ result: { status: 'async_launched', taskId: `w${++launches}` } }) as never)
  await start($)
  // Esc in the terminal leaves the workflow running; the person starts a quick check beside it.
  await launchesAndStops($, w)
  await w.clock.advance(20_000)
  await prompt($)
  await $.turn.start({ text: 'run the quick check', turnId: 'b' })
  await $.tool.call({ tool: 'Workflow', script: 'phase("Two")' } as never)
  await turn($, w, 200, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')] })
  await w.clock.advance(8_000)
  await prompt($, 'task-notification', { text: ended('w2') })
  await $.turn.start({ text: 'the check is done', turnId: 'c' })
  await turn($, w, 100, { tasks: [task('w1', 'workflow')] })
  expect(w.played).toEqual([])
  await w.clock.advance(20_000)
  await prompt($, 'task-notification', { text: ended('w1') })
  await $.turn.start({ text: 'the review is done', turnId: 'd' })
  await turn($, w, 100)
  expect(w.played).toEqual(['sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null, durationMs: 48_400 })
})

// Another session's message or the app's synthetic follow-up; a stopped report turn; a hold set at Esc.
// A prompt the person does not see as typed: another session's message, or the app's synthetic follow-up.
const meta = ($: Engine, kind: 'peer' | 'unclassified', text: string, turnId?: string) =>
  $.prompt.submit({
    text,
    wait: false,
    origin: { kind } as never,
    isMeta: true,
    ...(turnId === undefined ? {} : { turnId }),
  } as never)

const PEER = 'Another Claude session sent a message: could you look at the failing build when you have a moment?'

test('an isMeta prompt reaches the hooks beneath the mod as isMeta', async ($, on) => {
  const seen: unknown[] = []
  on('prompt.submit', (_, e) => {
    seen.push(e.isMeta)
    return { text: e.text }
  })
  await meta($, 'peer', PEER)
  expect(seen).toEqual([true])
})

for (const kind of ['peer', 'unclassified'] as const) {
  test(`a reply folded into the person’s turn does not make a later ${kind} turn theirs`, async ($, on) => {
    const w = world(on)
    await start($)
    await prompt($)
    await $.turn.start({ text: 'review it all', turnId: 'a' })
    await w.clock.advance(5_000)
    // Typed while the turn runs, and read by its next step.
    await prompt($, 'composer', { text: 'ok', turnId: 'a' })
    await step($, 'a')
    await turn($, w, 20_000, { tasks: [task('a1', 'subagent'), task('a2', 'subagent')] })
    expect(w.played).toEqual(['sounds/done.wav'])
    expect(w.json(MINE)).toMatchObject({ detail: 'Answered, 2 agents still running', isCleared: false })

    // One agent's report: the session's own turn, quiet (the merged fix).
    await prompt($, 'task-notification', { text: ended('a1') })
    await $.turn.start({ text: ended('a1'), turnId: 'b' })
    await turn($, w, 2_000, { tasks: [task('a2', 'subagent')] })
    expect(w.played).toHaveLength(1)

    // Then a turn the person did not start: another session's message, or the app's synthetic follow-up.
    await meta($, kind, PEER)
    await $.turn.start({ text: PEER, turnId: 'c' })
    await w.clock.settle()
    const rowAtStart = { detail: w.json(MINE).detail, isCleared: w.json(MINE).isCleared }
    await turn($, w, 30_000, { tasks: [task('a2', 'subagent')] })
    expect({ rowAtStart, played: w.played, row: w.json(MINE).detail }).toEqual({
      rowAtStart: { detail: 'Answered, 2 agents still running', isCleared: false },
      played: ['sounds/done.wav'],
      row: 'Answered, 2 agents still running',
    })
  })
}

// Terminal (no link): the prompt typed in the last step waits for its own turn; a peer message runs first.
test('terminal: a prompt queued behind a peer message is still the person’s when it runs', async ($, on) => {
  const w = world(on, { env: { HOME } })
  await start($, true)
  await prompt($, 'composer', { text: 'review it all' })
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await w.clock.advance(10_000)
  await prompt($, 'composer', { text: 'and the docs?', turnId: 'a' })
  await turn($, w, 10_000, { tasks: [task('w2', 'workflow')], durationMs: 20_000 })
  expect(w.played).toEqual(['sounds/done.wav'])

  await meta($, 'peer', PEER)
  await $.turn.start({ text: PEER, turnId: 'b' })
  await turn($, w, 1_000, { tasks: [task('w2', 'workflow')] })
  expect(w.played).toHaveLength(1)

  await $.turn.start({ text: 'and the docs?', turnId: 'c' })
  await w.clock.settle()
  expect(w.json(CLI)).toMatchObject({ isCleared: true })
  await turn($, w, 30_000, { tasks: [task('w2', 'workflow')] })
  expect(w.played).toHaveLength(2)
})

// The same stale reply, while a background agent's form waits on the person: the row that says so goes.
test('a peer turn that matches an old reply leaves the row of a form still waiting', async ($, on) => {
  const w = world(on)
  const answer = held()
  on('tool.call', async (_, e) => {
    if (String(e.tool).startsWith('mcp__form__')) {
      await $.classic.Elicitation({ mcp_server_name: 'form', message: 'Which one?', mode: 'form' })
      await answer.promise
    }
    return { result: {} }
  })
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await w.clock.advance(5_000)
  await prompt($, 'composer', { text: 'ok', turnId: 'a' })
  await step($, 'a')
  await turn($, w, 20_000, { tasks: [task('a1', 'subagent')] })
  // The background agent's MCP call puts a form up; the person is away.
  const asking = $.tool.call({ tool: 'mcp__form__ask', agentId: 'a1' } as never)
  await w.clock.advance(1_000)
  expect(w.json(MINE)).toMatchObject({ kind: 'input', detail: 'Has a form for you to fill in', isCleared: false })
  // Another session's message starts a turn while the form waits.
  await meta($, 'peer', PEER)
  await $.turn.start({ text: PEER, turnId: 'c' })
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'input', isCleared: false })
  answer.release()
  await asking
})

// As the test before, with a report turn between: the old reply is still known past it.
test('after a report turn, a peer turn that matches an old reply leaves the row of a waiting form', async ($, on) => {
  const w = world(on)
  const answer = held()
  on('tool.call', async (_, e) => {
    if (String(e.tool).startsWith('mcp__form__')) {
      await $.classic.Elicitation({ mcp_server_name: 'form', message: 'Which one?', mode: 'form' })
      await answer.promise
    }
    return { result: {} }
  })
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await w.clock.advance(5_000)
  await prompt($, 'composer', { text: 'ok', turnId: 'a' })
  await step($, 'a')
  await turn($, w, 20_000, { tasks: [task('a1', 'subagent'), task('a2', 'subagent')] })
  // One agent's report: the session's own turn.
  await prompt($, 'task-notification', { text: ended('a1') })
  await $.turn.start({ text: ended('a1'), turnId: 'b' })
  await turn($, w, 2_000, { tasks: [task('a2', 'subagent')] })
  // The other agent's MCP call puts a form up; the person is away.
  const asking = $.tool.call({ tool: 'mcp__form__ask', agentId: 'a2' } as never)
  await w.clock.advance(1_000)
  expect(w.json(MINE)).toMatchObject({ kind: 'input', detail: 'Has a form for you to fill in', isCleared: false })
  await meta($, 'peer', PEER)
  await $.turn.start({ text: PEER, turnId: 'c' })
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'input', isCleared: false })
  answer.release()
  await asking
})

// Comparable on every version: the stretch's finished row, not seen yet, goes when another session's message runs.
test('a peer turn that matches an old reply leaves the finished row the person has not seen', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await w.clock.advance(5_000)
  await prompt($, 'composer', { text: 'ok', turnId: 'a' })
  await step($, 'a')
  await turn($, w, 20_000, { tasks: [task('a1', 'subagent')] })
  // The agent's report: all done, and the stretch chimes.
  await w.clock.advance(30_000)
  await prompt($, 'task-notification', { text: ended('a1') })
  await $.turn.start({ text: ended('a1'), turnId: 'b' })
  await turn($, w, 2_000)
  expect(w.json(MINE)).toMatchObject({ kind: 'done', isCleared: false })
  // The person is away; another session's message starts a turn.
  await meta($, 'peer', PEER)
  await $.turn.start({ text: PEER, turnId: 'c' })
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'done', isCleared: false })
})

// ---- Holds after an interrupt. ----

const ended2 = (id: string) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`

// The app's stop button interrupts the turn and, in the app, the background work with it: no report comes.
test('app: stopping a report turn while other work is held does not make a later quick answer chime', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review both', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')] })

  // w1 is done; the person stops the session while it reads that report (which stops w2 too).
  await w.clock.advance(30_000)
  await prompt($, 'task-notification', { text: ended2('w1') })
  await $.turn.start({ text: ended2('w1'), turnId: 'b' })
  await turn($, w, 3_000, { reason: 'aborted' })

  // Half a minute later, a quick question.
  await w.clock.advance(30_000)
  const before = w.played.length
  await prompt($)
  await $.turn.start({ text: 'what did the first one find?', turnId: 'c' })
  await turn($, w, 1_000)
  const after = w.json(MINE)
  const newRow = after?.isCleared === false ? { kind: after.kind, durationMs: after.durationMs } : null
  expect({ added: w.played.slice(before), newRow }).toEqual({ added: [], newRow: null })
})

// The same with the report taken into a running prompt of the person's, which they then stop.
test('app: stopping a prompt that took in a report, with work held, leaves a quick answer quiet', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review both', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')] })

  await prompt($)
  await $.turn.start({ text: 'meanwhile, the docs', turnId: 'b' })
  await w.clock.advance(5_000)
  await prompt($, 'task-notification', { text: ended2('w1'), turnId: 'b' })
  await turn($, w, 3_000, { reason: 'aborted' })

  await w.clock.advance(30_000)
  const before = w.played.length
  await prompt($)
  await $.turn.start({ text: 'quick one', turnId: 'c' })
  await turn($, w, 1_000)
  expect(w.played.slice(before)).toEqual([])
})

// The work runs on after the interrupt (the terminal's Esc), and its end still chimes.
test('after Esc on a report turn, as in a terminal, the other held work still chimes as it ends', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review both', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow'), task('w2', 'workflow')] })
  await w.clock.advance(30_000)
  await prompt($, 'task-notification', { text: ended2('w1') })
  await $.turn.start({ text: ended2('w1'), turnId: 'b' })
  await turn($, w, 3_000, { reason: 'aborted' })
  await w.clock.advance(40_000)
  await prompt($, 'task-notification', { text: ended2('w2') })
  await $.turn.start({ text: ended2('w2'), turnId: 'c' })
  await turn($, w, 1_000)
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null, durationMs: 41_000 })
})

// ---- Held ids and holds that no classic.Stop described. ----

// A workflow launched by the main loop: the Workflow tool returns at once.
function launches(on: On) {
  on('tool.call', (_, e) =>
    String(e.tool) === 'Workflow'
      ? ({ result: { status: 'async_launched', taskId: 'w2' } } as never)
      : ({ result: {} } as never),
  )
}

test('a hold set at an Esc right after a launch is not thrown away by an earlier stretch’s ids', async ($, on) => {
  const w = world(on)
  launches(on)
  await start($)
  // An earlier stretch: w1 runs and ends, and its end chimes.
  await prompt($)
  await $.turn.start({ text: 'review it', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow')] })
  await w.clock.advance(30_000)
  await prompt($, 'task-notification', { text: ended2('w1') })
  await $.turn.start({ text: ended2('w1'), turnId: 'b' })
  await turn($, w, 1_000)
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/done.wav'])

  // Later the person starts w2 and presses Esc right after the launch; it runs on (terminal).
  await w.clock.advance(600_000)
  await prompt($)
  await $.turn.start({ text: 'review it again', turnId: 'c' })
  await $.tool.call({ tool: 'Workflow', script: 'x' } as never)
  await turn($, w, 2_000, { reason: 'aborted' })
  // Ten seconds on they ask a quick question while it runs; w2 ends 8 s after that.
  await w.clock.advance(10_000)
  await prompt($)
  await $.turn.start({ text: 'how far is it?', turnId: 'd' })
  await turn($, w, 1_000, { tasks: [task('w2', 'workflow')] })
  await w.clock.advance(8_000)
  await prompt($, 'task-notification', { text: ended2('w2') })
  await $.turn.start({ text: ended2('w2'), turnId: 'e' })
  await turn($, w, 1_000)
  // The stretch began at the Esc (as for a hold the last Stop described): 20 s, so it chimes.
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/done.wav', 'sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', durationMs: 20_000 })
})

test('a hold set at an Esc right after a launch, with no earlier stretch, chimes', async ($, on) => {
  const w = world(on)
  launches(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it again', turnId: 'c' })
  await $.tool.call({ tool: 'Workflow', script: 'x' } as never)
  await turn($, w, 2_000, { reason: 'aborted' })
  await w.clock.advance(10_000)
  await prompt($)
  await $.turn.start({ text: 'how far is it?', turnId: 'd' })
  await turn($, w, 1_000, { tasks: [task('w2', 'workflow')] })
  await w.clock.advance(8_000)
  await prompt($, 'task-notification', { text: ended2('w2') })
  await $.turn.start({ text: ended2('w2'), turnId: 'e' })
  await turn($, w, 1_000)
  expect(w.played).toEqual(['sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', durationMs: 20_000 })
})


test('a hold set at Esc right after a launch is not dropped as stale by an earlier stretch’s flag', async ($, on) => {
  const w = world(on)
  launches(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow')] })
  expect(w.played).toEqual(['sounds/done.wav'])
  // w1 is stopped from the app (no report); a quick question finds nothing running.
  await w.clock.advance(5_000)
  await prompt($)
  await $.turn.start({ text: 'is it still going?', turnId: 'b' })
  await turn($, w, 1_000)
  // The person starts w2 and presses Esc right after the launch; it runs on.
  await w.clock.advance(5_000)
  await prompt($)
  await $.turn.start({ text: 'review it again', turnId: 'c' })
  await $.tool.call({ tool: 'Workflow', script: 'x' } as never)
  await turn($, w, 2_000, { reason: 'aborted' })
  await w.clock.advance(10_000)
  await prompt($)
  await $.turn.start({ text: 'how far is it?', turnId: 'd' })
  await turn($, w, 1_000, { tasks: [task('w2', 'workflow')] })
  await w.clock.advance(8_000)
  await prompt($, 'task-notification', { text: ended2('w2') })
  await $.turn.start({ text: ended2('w2'), turnId: 'e' })
  await turn($, w, 1_000)
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', durationMs: 20_000 })
})

// The app's Stop ends the workflows and agents that run: a hold on them waits for nothing. Only a report of the work
// the hold waits for wakes it; a shell's, a monitor's, or one of work started since does not.
// A CI monitor's event as it wakes the session: the engine's words around the monitor's line.
const event = (id: string) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<status>event</status>\n` +
  `<summary>Monitor "CI" printed a line</summary>\n</task-notification>`

// The person's prompt, then their Stop in the app 5 s in. The app's stop also ends the workflows that run.
async function stoppedInApp($: Engine, w: ReturnType<typeof world>, id: string) {
  await prompt($)
  await $.turn.start({ text: 'and the docs?', turnId: id })
  await turn($, w, 5_000, { reason: 'aborted' })
}

// A row posted since `before` (its `at`), or undefined.
const newRow = (w: ReturnType<typeof world>, path: string, before: number) => {
  const row = w.json(path)
  return row !== undefined && row.at > before && !row.isCleared ? row : undefined
}

test('app: after a stop that ended a workflow, a 10 s background run asked for next stays quiet', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow')] })
  const before = w.played.length
  const at = START + 20_000
  await stoppedInApp($, w, 'b')
  await w.clock.advance(30_000)
  await prompt($)
  await $.turn.start({ text: 'run the tests in the background', turnId: 'c' })
  await turn($, w, 2_000, { tasks: [task('s1', 'shell')] })
  // The tests take 10 s; their end wakes the session, which says so in 2 s.
  await w.clock.advance(10_000)
  await prompt($, 'task-notification', { text: ended('s1') })
  await $.turn.start({ text: ended('s1'), turnId: 'd' })
  await turn($, w, 2_000)
  expect({ added: w.played.slice(before), row: newRow(w, MINE, at) ?? null }).toEqual({ added: [], row: null })
})

test('app: after a stop that ended a workflow, a 40 s background run chimes for its own run', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow')] })
  const before = w.played.length
  await stoppedInApp($, w, 'b')
  await w.clock.advance(120_000)
  await prompt($)
  await $.turn.start({ text: 'run the tests in the background', turnId: 'c' })
  await turn($, w, 2_000, { tasks: [task('s1', 'shell')] })
  await w.clock.advance(40_000)
  await prompt($, 'task-notification', { text: ended('s1') })
  await $.turn.start({ text: ended('s1'), turnId: 'd' })
  await turn($, w, 2_000)
  expect(w.played.slice(before)).toEqual(['sounds/done.wav'])
  // The tests ran from the Stop that listed them (2 s into the prompt) to the Stop after their report: 42 s.
  expect(w.json(MINE)).toMatchObject({ kind: 'done', durationMs: 42_000 })
})

test('app: after a stop that ended a workflow, a CI monitor line two minutes later stays quiet', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all and watch CI', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow'), task('m1', 'monitor')] })
  const before = w.played.length
  const at = START + 20_000
  await stoppedInApp($, w, 'b')
  await w.clock.advance(120_000)
  await prompt($, 'task-notification', { text: event('m1') })
  await $.turn.start({ text: event('m1'), turnId: 'c' })
  await turn($, w, 2_000, { tasks: [task('m1', 'monitor')] })
  expect({ added: w.played.slice(before), row: newRow(w, MINE, at) ?? null }).toEqual({ added: [], row: null })
})

test('app: a quick question after the stop, then the monitor line: still no chime', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all and watch CI', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow'), task('m1', 'monitor')] })
  const before = w.played.length
  const at = START + 20_000
  await stoppedInApp($, w, 'b')
  await w.clock.advance(20_000)
  await prompt($)
  await $.turn.start({ text: 'quick one', turnId: 'c' })
  await turn($, w, 1_000, { tasks: [task('m1', 'monitor')] })
  await w.clock.advance(600_000)
  await prompt($, 'task-notification', { text: event('m1') })
  await $.turn.start({ text: event('m1'), turnId: 'd' })
  await turn($, w, 2_000, { tasks: [task('m1', 'monitor')] })
  expect({ added: w.played.slice(before), row: newRow(w, MINE, at) ?? null }).toEqual({ added: [], row: null })
})

test('app: a failed turn’s workflow stopped from the task list leaves the next short run quiet', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: { status: 'async_launched', taskId: 'w1' } }) as never)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'f' })
  await $.tool.call({ tool: 'Workflow', script: 'phase("One")' } as never)
  await w.clock.advance(80)
  await $.classic.StopFailure({
    error: 'rate_limit',
    last_assistant_message: 'API Error: Request rejected (429)',
  } as never)
  await $.turn.complete({ answer: '', durationMs: 80, isAborted: false, turnId: 'f', reason: 'error' } as never)
  await w.clock.settle()
  const before = w.played.length
  // The person stops the workflow from the app's task list: no report comes. 20 s later the app goes on by itself.
  await w.clock.advance(20_000)
  await prompt($, 'sdk')
  await $.turn.start({ text: 'continue', turnId: 'r' })
  await turn($, w, 2_000, { tasks: [task('s1', 'shell')] })
  await w.clock.advance(8_000)
  await prompt($, 'task-notification', { text: ended('s1') })
  await $.turn.start({ text: ended('s1'), turnId: 'b' })
  await turn($, w, 2_000)
  expect(w.played.slice(before)).toEqual([])
})

test('app: a failed turn’s second workflow chimes as it ends, even if the first one’s report fails', async ($, on) => {
  const w = world(on)
  let n = 0
  on('tool.call', () => ({ result: { status: 'async_launched', taskId: `w${++n}` } }) as never)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all, twice', turnId: 'f' })
  await $.tool.call({ tool: 'Workflow', script: 'phase("One")' } as never)
  await $.tool.call({ tool: 'Workflow', script: 'phase("Two")' } as never)
  await w.clock.advance(80)
  await $.classic.StopFailure({
    error: 'rate_limit',
    last_assistant_message: 'API Error: Request rejected (429)',
  } as never)
  await $.turn.complete({ answer: '', durationMs: 80, isAborted: false, turnId: 'f', reason: 'error' } as never)
  await w.clock.settle()
  const before = w.played.length
  await w.clock.advance(300_000)
  await prompt($, 'task-notification', { text: ended('w1') })
  await fails($, w, 'API Error: Request rejected (429)')
  await w.clock.advance(300_000)
  await prompt($, 'task-notification', { text: ended('w2') })
  await $.turn.start({ text: ended('w2'), turnId: 'c' })
  await turn($, w, 2_000)
  expect(w.played.slice(before)).toEqual(['sounds/done.wav'])
})

test('app: a stop that ended a workflow, then a quick prompt: quiet', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow')] })
  const before = w.played.length
  await stoppedInApp($, w, 'b')
  await w.clock.advance(30_000)
  await prompt($)
  await $.turn.start({ text: 'quick one', turnId: 'c' })
  await turn($, w, 1_000)
  expect(w.played.slice(before)).toEqual([])
})

test('terminal: Esc while a workflow runs on, and its end chimes, timed from the Esc', async ($, on) => {
  const w = world(on, { env: { HOME } })
  await start($, true)
  await prompt($, 'sdk')
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow')] })
  const before = w.played.length
  await prompt($, 'sdk')
  await $.turn.start({ text: 'and the docs?', turnId: 'b' })
  await turn($, w, 5_000, { reason: 'aborted' })
  await w.clock.advance(30_000)
  await prompt($, 'task-notification', { text: ended('w1') })
  await $.turn.start({ text: ended('w1'), turnId: 'c' })
  await turn($, w, 2_000)
  expect(w.played.slice(before)).toEqual(['sounds/done.wav'])
  expect(w.json(CLI)).toMatchObject({ kind: 'done', durationMs: 32_000 })
})

// A held workflow that ends while the person's next busy prompt runs, whose report comes after it.

test('app: a workflow that ends in the last step of the next prompt still counts from the first', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow')] })
  await w.clock.advance(40_000)
  // The person asks for a quick check too; w1 ends while that turn runs, and its report waits for the turn to end.
  await prompt($)
  await $.turn.start({ text: 'and run the quick check', turnId: 'b' })
  await turn($, w, 6_000, { tasks: [task('w2', 'workflow')] })
  await prompt($, 'task-notification', { text: ended('w1') })
  await $.turn.start({ text: ended('w1'), turnId: 'c' })
  await turn($, w, 1_000, { tasks: [task('w2', 'workflow')] })
  await w.clock.advance(2_000)
  await prompt($, 'task-notification', { text: ended('w2') })
  await $.turn.start({ text: ended('w2'), turnId: 'd' })
  await turn($, w, 1_000)
  // From the first prompt: 20 + 40 + 6 + 1 + 2 + 1 = 70 s.
  expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null, durationMs: 70_000 })
})

// Reports read inside the person's own turn (a running turn reads one at its next step after a tool call).

// The app's stop that ended a workflow, then a quick question: the hold the stop left is stale now.
async function staleAfterAppStop($: Engine, w: ReturnType<typeof world>) {
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow')] })
  await prompt($)
  await $.turn.start({ text: 'and the docs?', turnId: 'b' })
  await turn($, w, 5_000, { reason: 'aborted' })
  await w.clock.advance(30_000)
  await prompt($)
  await $.turn.start({ text: 'quick one', turnId: 'c' })
  await turn($, w, 1_000)
  await w.clock.advance(60_000)
}

test('app: after a stop and a quick question, a 10 s prompt whose shell reports in it stays quiet', async ($, on) => {
  const w = world(on)
  await staleAfterAppStop($, w)
  const before = w.played.length
  await prompt($)
  await $.turn.start({ text: 'run the linter', turnId: 'd' })
  await w.clock.advance(6_000)
  await prompt($, 'task-notification', { text: ended('s9'), turnId: 'd' })
  await turn($, w, 4_000, { durationMs: 10_000 })
  expect(w.played.slice(before)).toEqual([])
})

test('app: after a stop and a quick question, a 10 s prompt whose workflow reports in it is quiet', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: { status: 'async_launched', taskId: 'w2' } }) as never)
  await staleAfterAppStop($, w)
  const before = w.played.length
  await prompt($)
  await $.turn.start({ text: 'check it quickly', turnId: 'd' })
  await $.tool.call({ tool: 'Workflow', script: 'phase("One")' } as never)
  await w.clock.advance(6_000)
  await prompt($, 'task-notification', { text: ended('w2'), turnId: 'd' })
  await turn($, w, 4_000, { durationMs: 10_000 })
  expect(w.played.slice(before)).toEqual([])
})

test('app: after work stopped from the app, new work that reports in its turn counts from that turn', async ($, on) => {
  const w = world(on)
  let n = 1
  on('tool.call', () => ({ result: { status: 'async_launched', taskId: `w${++n}` } }) as never)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('w1', 'workflow')] })
  // The person stops w1 from the app's task list: no report comes. Ten minutes later they start new work.
  await w.clock.advance(600_000)
  await prompt($)
  await $.turn.start({ text: 'check two things', turnId: 'b' })
  await $.tool.call({ tool: 'Workflow', script: 'phase("Two")' } as never)
  await $.tool.call({ tool: 'Workflow', script: 'phase("Three")' } as never)
  await w.clock.advance(6_000)
  await prompt($, 'task-notification', { text: ended('w2'), turnId: 'b' })
  await turn($, w, 4_000, { tasks: [task('w3', 'workflow')], durationMs: 10_000 })
  await w.clock.advance(20_000)
  await prompt($, 'task-notification', { text: ended('w3') })
  await $.turn.start({ text: ended('w3'), turnId: 'c' })
  await turn($, w, 1_000)
  // 10 s of the turn, 20 s on, 1 s of the report.
  expect(w.json(MINE)).toMatchObject({ kind: 'done', durationMs: 31_000 })
})

// The same with a background agent, which the app's stop also ends.

test('app: after a stop that ended a background agent, a 10 s background run next stays quiet', async ($, on) => {
  const w = world(on)
  await start($)
  await prompt($)
  await $.turn.start({ text: 'review it all', turnId: 'a' })
  await turn($, w, 20_000, { tasks: [task('a1', 'subagent')] })
  const before = w.played.length
  await stoppedInApp($, w, 'b')
  await w.clock.advance(30_000)
  await prompt($)
  await $.turn.start({ text: 'run the tests in the background', turnId: 'c' })
  await turn($, w, 2_000, { tasks: [task('s1', 'shell')] })
  await w.clock.advance(10_000)
  await prompt($, 'task-notification', { text: ended('s1') })
  await $.turn.start({ text: ended('s1'), turnId: 'd' })
  await turn($, w, 2_000)
  expect(w.played.slice(before)).toEqual([])
})
