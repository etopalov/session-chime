import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { CLI, DIR, MINE, PANE, START, command, held, prompt, start, stop, task, turn, world } from './world'
import type { App } from './world'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const REFRESH = 15_000

type World = ReturnType<typeof world>
type AppRow = App['rows'][number]

const at = (ms: number) => new Date(ms).toISOString()
const linkOf = (id: string) => `claude://claude.ai/epitaxy/${id}`
const fileOf = (id: string) => `${DIR}/sessions/${id}.json`
const goneOf = (id: string) => `${DIR}/dismissed/${id}.json`

// The app's row of a session, last active 3 minutes before the start.
const row = (sessionId: string, state?: string, extra: Partial<AppRow> = {}): AppRow => ({
  sessionId,
  title: sessionId,
  cwd: '/Users/tester/code/web',
  lastActivityAt: at(START - 3 * MINUTE),
  link: linkOf(sessionId),
  ...(state === undefined ? {} : { state }),
  ...extra,
})

// An app whose window shows this session.
const app = (rows: AppRow[], extra: Partial<App> = {}): App => ({
  rows: [row('local_me', 'idle'), ...rows],
  shownIn: 'the main pane',
  ...extra,
})

// What a session posted `ago` ms ago.
function post(w: World, id: string, kind: 'done' | 'input' | 'error', ago: number, extra: Record<string, unknown> = {}) {
  const value = {
    id,
    title: id,
    cwd: '/Users/tester/code/api',
    kind,
    at: w.clock.now() - ago,
    durationMs: kind === 'input' ? 0 : MINUTE,
    isCleared: false,
    link: linkOf(id),
    detail: null,
    ...extra,
  }
  w.put(fileOf(id), value, ago)
}

// One session for each thing a post can say, and one that never posted.
function postEach(w: World) {
  post(w, 'local_done', 'done', 5 * MINUTE, { detail: 'Answered, 1 workflow still running' })
  post(w, 'local_input', 'input', 6 * MINUTE, { detail: 'Wants to run a command' })
  post(w, 'local_error', 'error', 7 * MINUTE, { detail: 'Stopped: Usage limit reached' })
  post(w, 'local_ask', 'done', 8 * MINUTE, { detail: 'Merge it into main?', isAsk: true })
}
const EACH = ['local_none', 'local_done', 'local_input', 'local_error', 'local_ask']

const NONE = { needs: [] as string[], finished: [] as string[] }

// The inbox as the person reads it: under each heading, what every row says.
async function inbox($: Engine) {
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const lines = (await ui.findAll({ type: 'Text' })).map(node => node.text)
  await ui.unmount()
  const shown = { needs: [] as string[], finished: [] as string[] }
  let list: string[] | undefined
  for (const line of lines) {
    if (/^NEEDS YOU · /.test(line)) list = shown.needs
    else if (/^FINISHED · /.test(line)) list = shown.finished
    else if (/^Rows clear/.test(line)) list = undefined
    else if (/^(local|cli)_/.test(line)) list?.push(line)
    else if (list !== undefined && list.length > 0) list.push(`${list.pop()} | ${line}`)
  }
  return shown
}

// The person opens this session's view, or leaves it.
const attach = ($: Engine, surface: 'desktop' | 'mobile' = 'desktop') => $.session.attach({ surface, clientId: 'view-1' })
const detach = ($: Engine, reason: 'detach' | 'end' = 'detach') =>
  $.session.detach({ surface: 'desktop', clientId: 'view-1', reason })

async function press($: Engine, id: string) {
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: id })
  await ui.unmount()
}

// ---- What the app's sidebar shows decides which rows are listed

const LISTED: Record<string, { needs: string[]; finished: string[] }> = {
  // A question stays until it is answered, in the post's words where it has some.
  needs_input: {
    needs: [
      'local_none | Needs your input | web · 3m ago',
      'local_done | Waits for your answer | api · 5m ago · ran 1m 0s',
      'local_input | Wants to run a command | api · 6m ago',
      'local_error | Stopped: Usage limit reached | api · 7m ago · ran 1m 0s',
      'local_ask | Merge it into main? | api · 8m ago · ran 1m 0s',
    ],
    finished: [],
  },
  failed: {
    needs: [
      'local_none | Failed | web · 3m ago',
      'local_input | Failed | web · 3m ago',
      'local_done | Failed | api · 5m ago · ran 1m 0s',
      'local_error | Stopped: Usage limit reached | api · 7m ago · ran 1m 0s',
      'local_ask | Failed | api · 8m ago · ran 1m 0s',
    ],
    finished: [],
  },
  // Nothing of it still runs, and a dialog that was up is not.
  unread: {
    needs: [
      'local_error | Stopped: Usage limit reached | api · 7m ago · ran 1m 0s',
      'local_ask | Merge it into main? | api · 8m ago · ran 1m 0s',
    ],
    finished: ['local_none | web · 3m ago', 'local_input | web · 3m ago', 'local_done | api · 5m ago · ran 1m 0s'],
  },
  // The answer it gave before is still to be read.
  working: {
    needs: [
      'local_error | Stopped: Usage limit reached | api · 7m ago · ran 1m 0s',
      'local_ask | Merge it into main? | api · 8m ago · ran 1m 0s',
    ],
    finished: ['local_done | Answered, 1 workflow still running | api · 5m ago · ran 1m 0s'],
  },
  idle: NONE,
}
// What the posts say by themselves.
const POSTED = {
  needs: [
    'local_input | Wants to run a command | api · 6m ago',
    'local_error | Stopped: Usage limit reached | api · 7m ago · ran 1m 0s',
    'local_ask | Merge it into main? | api · 8m ago · ran 1m 0s',
  ],
  finished: ['local_done | Answered, 1 workflow still running | api · 5m ago · ran 1m 0s'],
}

for (const [state, listed] of Object.entries(LISTED)) {
  test(`sessions the app shows as ${state} are listed as that`, async ($, on) => {
    const w = world(on, { surfaces: ['desktop'], app: app(EACH.map(id => row(id, state))) })
    postEach(w)
    await start($)
    await w.clock.settle()
    const shown = await inbox($)
    expect({ needs: [...shown.needs].sort(), finished: [...shown.finished].sort() }).toEqual({
      needs: [...listed.needs].sort(),
      finished: [...listed.finished].sort(),
    })
    expect(w.played).toEqual([])
    expect(w.panes).toEqual([])
  })
}

const SILENT: Record<string, Partial<App>> = {
  'does not answer': { isDown: true },
  'has no session list': { list: { isError: true, text: 'Not available in this session.' } },
  'gives a list the engine cut short': { list: { isError: false, text: 'Error: result (155,892 characters) exceeds maximum' } },
  'gives half a list': { list: { isError: false, text: '[\n  {\n    "sessionId": "local_do' } },
}
for (const [name, how] of Object.entries(SILENT)) {
  test(`where the app ${name}, the posts speak for themselves`, async ($, on) => {
    const desktop = app(EACH.map(id => row(id)), how)
    const w = world(on, { surfaces: ['desktop'], app: desktop })
    postEach(w)
    await start($)
    await w.clock.advance(6_000)
    expect(await inbox($)).toEqual(POSTED)
  })
}

test('where the app names no states, the posts speak for themselves, under the app’s titles', async ($, on) => {
  const w = world(on, { surfaces: ['desktop'], app: app(EACH.map(id => row(id, undefined, { title: `${id}_renamed` }))) })
  postEach(w)
  await start($)
  await w.clock.settle()
  const renamed = (rows: string[]) => rows.map(line => line.replace(/^(local_\w+)/, '$1_renamed'))
  expect(await inbox($)).toEqual({ needs: renamed(POSTED.needs), finished: renamed(POSTED.finished) })
})

test('the last answer counts for a minute, then the posts speak again', async ($, on) => {
  const desktop = app([row('local_none', 'needs_input'), row('local_done', 'unread')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  post(w, 'local_done', 'done', 5 * MINUTE, { detail: 'Answered, 1 workflow still running' })
  await start($)
  await w.clock.settle()
  desktop.list = { isError: true, text: 'Not available in this session.' }
  desktop.rows = []
  desktop.isDown = true
  await w.clock.advance(50_000)
  expect((await inbox($)).needs).toEqual(['local_none | Needs your input | web · 3m ago'])
  await w.clock.advance(14_000)
  expect(await inbox($)).toEqual({
    needs: [],
    finished: ['local_done | Answered, 1 workflow still running | api · 6m ago · ran 1m 0s'],
  })
})

test('one answer without marks leaves the last ones standing', async ($, on) => {
  const desktop = app([row('local_card', 'needs_input'), row('local_quick', 'unread')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await w.clock.settle()
  const before = await inbox($)
  expect([before.needs.length, before.finished.length]).toEqual([1, 1])
  // Its window took too long to say; other work of the waiting session goes on.
  const active = { lastActivityAt: at(START + 5_000) }
  desktop.rows = [row('local_me'), row('local_card', undefined, active), row('local_quick')]
  await w.clock.advance(REFRESH)
  expect(await inbox($)).toEqual(before)
  desktop.rows = [row('local_me', 'idle'), row('local_card', 'needs_input', active), row('local_quick', 'unread')]
  await w.clock.advance(REFRESH)
  expect(await inbox($)).toEqual(before)
  // An app that names none any more is taken at its word after a minute.
  desktop.rows = [row('local_me'), row('local_card'), row('local_quick')]
  await w.clock.advance(MINUTE + REFRESH)
  expect(await inbox($)).toEqual(NONE)
})

test('a session that waits anew since this one was last open tells the age of that wait', async ($, on) => {
  const surfaces = ['desktop']
  const desktop = app([row('local_x', 'needs_input')])
  const w = world(on, { surfaces, app: desktop })
  await start($)
  await w.clock.settle()
  expect((await inbox($)).needs).toEqual(['local_x | Needs your input | web · 3m ago'])
  surfaces.pop()
  await w.clock.advance(20 * MINUTE)
  desktop.rows = [row('local_me', 'idle'), row('local_x', 'needs_input', { lastActivityAt: at(START + 19 * MINUTE) })]
  surfaces.push('desktop')
  await attach($)
  await w.clock.settle()
  expect((await inbox($)).needs).toEqual(['local_x | Needs your input | web · 1m ago'])
})

test('a question that has waited for a day stays, though 50 other sessions are newer', async ($, on) => {
  const others = Array.from({ length: 60 }, (_, i) => row(`local_n${i}`, 'idle'))
  const w = world(on, { surfaces: ['desktop'], app: app([...others, row('local_far', 'needs_input')]) })
  post(w, 'local_far', 'done', 24 * HOUR - 2 * MINUTE)
  await start($)
  await w.clock.settle()
  expect((await inbox($)).needs.length).toBe(1)
  await w.clock.advance(5 * MINUTE)
  expect((await inbox($)).needs).toEqual(['local_far | Waits for your answer | api · 1d ago · ran 1m 0s'])
})

test('what waits is listed however long it has, finished work for a day', async ($, on) => {
  const long = { lastActivityAt: at(START - 50 * HOUR) }
  const w = world(on, {
    surfaces: ['desktop'],
    app: app([
      row('local_card', 'needs_input', long),
      row('local_ask', 'needs_input', long),
      row('local_failed', 'failed', long),
      row('local_done', 'unread', long),
      row('local_quick', 'unread', long),
    ]),
  })
  post(w, 'local_ask', 'done', 49 * HOUR)
  post(w, 'local_done', 'done', 25 * HOUR)
  await start($)
  await w.clock.settle()
  const shown = await inbox($)
  expect(shown.finished).toEqual([])
  expect([...shown.needs].sort()).toEqual([
    'local_ask | Waits for your answer | api · 2d ago · ran 1m 0s',
    'local_card | Needs your input | web · 2d ago',
    'local_failed | Failed | web · 2d ago',
  ])
})

test('work the person has read leaves every inbox for good, and shows again once there is more', async ($, on) => {
  const desktop = app([row('local_x', 'idle')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  post(w, 'local_x', 'done', 5 * MINUTE)
  await start($)
  await w.clock.settle()
  // Put away in the file every session reads, terminals and older versions of the mod included.
  expect(w.json(goneOf('local_x'))).toEqual({ at: START - 5 * MINUTE, mark: null })

  // A turn too short for a post.
  desktop.rows = [row('local_me', 'idle'), row('local_x', 'unread', { lastActivityAt: at(START + 10_000) })]
  await w.clock.advance(REFRESH)
  expect(await inbox($)).toEqual({ needs: [], finished: ['local_x | web · just now'] })

  desktop.rows = [row('local_me', 'idle'), row('local_x', 'idle')]
  await w.clock.advance(REFRESH)
  expect(await inbox($)).toEqual(NONE)
  // Nor does it come back when the app stops answering.
  desktop.isDown = true
  await w.clock.advance(70_000)
  expect(await inbox($)).toEqual(NONE)
})

test('a post newer than the app’s mark speaks for itself for a while', async ($, on) => {
  const desktop = app([row('local_x', 'idle'), row('local_y', 'needs_input')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  post(w, 'local_y', 'input', MINUTE, { detail: 'Wants to edit files' })
  await start($)
  await w.clock.settle()

  // One puts a dialog up, the other is answered: the app has yet to say so.
  post(w, 'local_x', 'input', 0, { detail: 'Wants to run a command' })
  post(w, 'local_y', 'input', 0, { detail: 'Wants to edit files', isCleared: true })
  await w.clock.advance(REFRESH + 2_000)
  expect((await inbox($)).needs).toEqual(['local_x | Wants to run a command | api · just now'])

  // It goes on saying the opposite: then it is right.
  await w.clock.advance(REFRESH)
  expect((await inbox($)).needs).toEqual(['local_y | Needs your input | web · just now'])
})

test('a finished session that turns out to wait for an answer moves up, in silence', async ($, on) => {
  const desktop = app([row('local_x', 'working')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await w.clock.advance(10_000)
  post(w, 'local_x', 'done', 0)
  await w.clock.advance(2_000)
  expect((await inbox($)).finished).toEqual(['local_x | api · just now · ran 1m 0s'])

  desktop.rows = [row('local_me', 'idle'), row('local_x', 'needs_input')]
  await w.clock.advance(5_000)
  expect(await inbox($)).toEqual({
    needs: ['local_x | Waits for your answer | api · just now · ran 1m 0s'],
    finished: [],
  })
  expect(w.played).toEqual([])
  expect(w.panes).toEqual(['chime-inbox'])
})

test('a waiting row that was cleared stays away until there is something new to answer', async ($, on) => {
  const waits = [row('local_me', 'idle'), row('local_card', 'needs_input'), row('local_x', 'needs_input')]
  const desktop = app([])
  desktop.rows = waits
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  post(w, 'local_x', 'done', 5 * MINUTE)
  await start($)
  await w.clock.settle()
  expect((await inbox($)).needs.length).toBe(2)
  await command($, 'clear')
  expect(w.json(goneOf('local_card'))).toEqual({ at: START - 3 * MINUTE, mark: 'needs_input' })
  expect(w.json(goneOf('local_x'))).toEqual({ at: START - 5 * MINUTE, mark: 'needs_input' })
  // Other work of theirs goes on meanwhile.
  desktop.rows = waits.map(one => ({ ...one, lastActivityAt: at(START + 5_000) }))
  await w.clock.advance(3 * REFRESH)
  expect(await inbox($)).toEqual(NONE)

  // Answered, and then the next card.
  desktop.rows = [row('local_me', 'idle'), row('local_card', 'working'), row('local_x', 'needs_input')]
  await w.clock.advance(REFRESH)
  expect(w.json(goneOf('local_card'))).toEqual({ at: START - 3 * MINUTE, mark: null })
  desktop.rows = waits
  await w.clock.advance(REFRESH)
  expect((await inbox($)).needs).toEqual(['local_card | Needs your input | web · 4m ago'])

  // The other puts a new dialog up under the same mark.
  post(w, 'local_x', 'input', 0, { detail: 'Has a question for you' })
  await w.clock.advance(2_000)
  expect((await inbox($)).needs[0]).toBe('local_x | Has a question for you | api · just now')
})

for (const how of ['does not answer', 'leaves out what it knows'] as const) {
  test(`a waiting row that was cleared in another session stays away, though the app ${how} here once`, async ($, on) => {
    const desktop = app([row('local_x', 'working')])
    const w = world(on, { surfaces: ['desktop'], app: desktop })
    await start($)
    await w.clock.settle()
    // A quick turn of it ends on a question, so only the app tells of that, and the person clears the row over there.
    await w.clock.advance(10_000)
    w.put(goneOf('local_x'), { at: START + 5_000, mark: 'needs_input' })
    if (how === 'does not answer') desktop.isDown = true
    desktop.rows = [row('local_me', 'idle'), row('local_x')]
    await w.clock.advance(REFRESH)
    desktop.isDown = false
    desktop.rows = [row('local_me', 'idle'), row('local_x', 'needs_input')]
    await w.clock.advance(2 * REFRESH)
    expect(await inbox($)).toEqual(NONE)

    // Answered, and then the next question.
    desktop.rows = [row('local_me', 'idle'), row('local_x', 'working')]
    await w.clock.advance(REFRESH)
    desktop.rows = [row('local_me', 'idle'), row('local_x', 'needs_input')]
    await w.clock.advance(REFRESH)
    expect((await inbox($)).needs.length).toBe(1)
  })
}

test('a row put away without a mark, as 0.4.0 or a terminal does, stays away until it is read', async ($, on) => {
  const desktop = app([row('local_x', 'unread')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  post(w, 'local_x', 'done', 5 * MINUTE)
  w.put(goneOf('local_x'), { at: START - 5 * MINUTE })
  await start($)
  await w.clock.advance(REFRESH)
  expect(await inbox($)).toEqual(NONE)
  expect(w.json(goneOf('local_x'))).toEqual({ at: START - 5 * MINUTE })

  desktop.rows = [row('local_me', 'idle'), row('local_x', 'idle')]
  await w.clock.advance(REFRESH)
  desktop.rows = [row('local_me', 'idle'), row('local_x', 'unread', { lastActivityAt: at(START + 20_000) })]
  await w.clock.advance(REFRESH)
  expect((await inbox($)).finished).toEqual(['local_x | web · just now'])
})

test('a question that was opened before the app marked it comes back, and goes as it is cleared', async ($, on) => {
  const desktop = app([row('local_x', 'working')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await w.clock.settle()
  post(w, 'local_x', 'done', 0)
  await w.clock.advance(2_000)
  await press($, 'local_x')
  expect(w.json(goneOf('local_x'))).toEqual({ at: START })
  expect(await inbox($)).toEqual(NONE)

  // The app has summed it up by now. A session was last active a little before its post, by the app's time.
  desktop.rows = [row('local_me', 'idle'), row('local_x', 'needs_input', { lastActivityAt: at(START - 100) })]
  await w.clock.advance(5 * MINUTE)
  expect((await inbox($)).needs).toEqual(['local_x | Needs your input | web · 5m ago'])
  await command($, 'clear')
  await w.clock.advance(5 * MINUTE)
  expect(await inbox($)).toEqual(NONE)
})

test('a card of a session whose answer was put away while it worked on is listed', async ($, on) => {
  const desktop = app([row('local_x', 'working'), row('local_y', 'needs_input')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  post(w, 'local_x', 'done', 5 * MINUTE, { detail: 'Answered, 1 workflow still running' })
  await start($)
  await w.clock.settle()
  await press($, 'local_x')
  // As a terminal or 0.4.0 does.
  post(w, 'local_y', 'done', 5 * MINUTE)
  w.put(goneOf('local_y'), { at: START - 5 * MINUTE })
  desktop.rows = [row('local_me', 'idle'), row('local_x', 'needs_input'), row('local_y', 'needs_input')]
  await w.clock.advance(MINUTE)
  expect((await inbox($)).needs.length).toBe(2)
})

for (const [mark, kind] of [['failed', 'input'], ['unread', 'input'], ['unread', 'done']] as const) {
  test(`a row goes as it is cleared, though its post is newer than the app’s time: ${kind}, ${mark}`, async ($, on) => {
    const desktop = app([row('local_x', kind === 'done' ? 'idle' : mark, { lastActivityAt: at(START - 5 * MINUTE - 100) })])
    const w = world(on, { surfaces: ['desktop'], app: desktop })
    post(w, 'local_x', kind, 5 * MINUTE)
    await start($)
    await w.clock.settle()
    desktop.rows = desktop.rows.map(one => (one.sessionId === 'local_x' ? { ...one, state: mark } : one))
    await w.clock.advance(REFRESH)
    const shown = await inbox($)
    expect(shown.needs.length + shown.finished.length).toBe(1)
    await command($, 'clear')
    expect(await inbox($)).toEqual(NONE)
    await w.clock.advance(3 * REFRESH)
    expect(await inbox($)).toEqual(NONE)
  })
}

test('a row that was read since the app was asked goes at once', async ($, on) => {
  const w = world(on, { surfaces: ['desktop'], app: app([row('local_x', 'unread')]) })
  post(w, 'local_x', 'done', 5 * MINUTE)
  await start($)
  await w.clock.advance(1_000)
  expect((await inbox($)).finished.length).toBe(1)
  // As that session's own copy does when the person opens it.
  w.put(goneOf('local_x'), { at: START - 5 * MINUTE, mark: null })
  await w.clock.advance(2_000)
  expect(await inbox($)).toEqual(NONE)
  // The app still says so when it is asked again: they marked it as unread.
  await w.clock.advance(REFRESH)
  expect((await inbox($)).finished).toEqual(['local_x | web · 3m ago'])
})

test('rows cleared while the app has yet to catch up do not come back with its mark', async ($, on) => {
  const desktop = app([row('local_x', 'working')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await w.clock.settle()
  post(w, 'local_x', 'done', 0)
  await w.clock.advance(2_000)
  await command($, 'clear')
  expect(w.json(goneOf('local_x'))).toEqual({ at: START })
  await w.clock.advance(2 * REFRESH)
  desktop.rows = [row('local_me', 'idle'), row('local_x', 'unread', { lastActivityAt: at(START + 8_000) })]
  await w.clock.advance(2 * REFRESH)
  expect(await inbox($)).toEqual(NONE)
})

test('a side chat that waits is listed once, not with the session it belongs to', async ($, on) => {
  const w = world(on, {
    surfaces: ['desktop'],
    app: app([
      row('local_side', 'needs_input', { sideChat: true, isRunning: true, startedBy: 'local_parent' }),
      row('local_parent', 'needs_input'),
      // With a row of its own in the sidebar it leaves its session's mark alone: that one waits as well.
      row('local_nested', 'needs_input', { sideChat: true, isRunning: true, nestedUnder: 'local_busy', startedBy: 'local_busy' }),
      row('local_busy', 'needs_input'),
      // So it does where its answer ends on a question.
      row('local_asked', 'needs_input', { sideChat: true, isRunning: false, startedBy: 'local_other' }),
      row('local_other', 'needs_input'),
    ]),
  })
  post(w, 'local_parent', 'done', 5 * MINUTE)
  await start($)
  await w.clock.settle()
  const shown = await inbox($)
  expect(shown.finished).toEqual(['local_parent | api · 5m ago · ran 1m 0s'])
  const waiting = ['local_asked', 'local_busy', 'local_nested', 'local_other', 'local_side']
  expect(shown.needs.map(line => line.split(' ')[0]).sort()).toEqual(waiting)
})

test('a session that has failed stays listed while a side chat of it waits', async ($, on) => {
  const side = row('local_side', 'needs_input', { sideChat: true, isRunning: true, startedBy: 'local_failed' })
  const w = world(on, { surfaces: ['desktop'], app: app([row('local_failed', 'failed'), side]) })
  await start($)
  await w.clock.settle()
  const shown = (await inbox($)).needs.map(line => line.split(' ')[0]).sort()
  expect(shown).toEqual(['local_failed', 'local_side'])
})

test('this session’s finished work is not in its own pane while a side chat of it waits', async ($, on) => {
  const desktop = app([row('local_side', 'needs_input', { sideChat: true, isRunning: true, startedBy: 'local_me' })])
  desktop.rows[0] = row('local_me', 'needs_input')
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await turn($, w, MINUTE)
  await w.clock.advance(MINUTE)
  const shown = await inbox($)
  expect([shown.needs.length, shown.finished.length]).toEqual([1, 0])
})

test('this session is listed in its own pane only while it waits for an answer', async ($, on) => {
  const desktop = app([])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await w.clock.settle()
  await turn($, w, MINUTE)
  expect(w.json(MINE)).toMatchObject({ kind: 'done', isCleared: false })
  expect(await inbox($)).toEqual(NONE)

  // The app counts it as read, being on screen: whether anybody looked, nobody knows.
  await w.clock.advance(3 * REFRESH)
  expect(w.json(goneOf('local_me'))).toBeUndefined()

  desktop.rows = [row('local_me', 'needs_input')]
  await w.clock.advance(REFRESH)
  expect((await inbox($)).needs).toEqual(['local_me | Waits for your answer | billing · 1m ago · ran 1m 0s'])
  desktop.rows = [row('local_me', 'failed')]
  await w.clock.advance(REFRESH)
  expect(await inbox($)).toEqual(NONE)
})

test('this session’s card leaves its own pane with the reply, and the next one tells its own age', async ($, on) => {
  const desktop = app([])
  desktop.rows = [row('local_me', 'needs_input', { lastActivityAt: at(START - 20 * MINUTE) })]
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await w.clock.settle()
  expect((await inbox($)).needs).toEqual(['local_me | Needs your input | web · 20m ago'])

  // The turn that asked was too short to post, so only the app tells of it, and it is not asked again yet.
  await prompt($)
  await w.clock.settle()
  expect(await inbox($)).toEqual(NONE)
  desktop.rows = [row('local_me', 'needs_input', { lastActivityAt: at(START + 5_000) })]
  await w.clock.advance(REFRESH)
  expect((await inbox($)).needs).toEqual(['local_me | Needs your input | web · just now'])
})

test('this session’s card leaves its own pane as a prompt that was typed ahead runs', async ($, on) => {
  const desktop = app([])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await prompt($, 'composer', { text: 'build it' })
  await $.turn.start({ text: 'build it', turnId: 'a' })
  await prompt($, 'composer', { text: 'then write the docs', turnId: 'a' })
  desktop.rows = [row('local_me', 'needs_input')]
  await w.clock.advance(REFRESH)
  expect((await inbox($)).needs.length).toBe(1)
  await $.turn.start({ text: 'then write the docs', turnId: 'b' })
  await w.clock.settle()
  expect(await inbox($)).toEqual(NONE)
})

test('a waiting row that was cleared does not come back with the reply', async ($, on) => {
  const desktop = app([])
  desktop.rows = [row('local_me', 'needs_input')]
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await w.clock.settle()
  expect((await inbox($)).needs.length).toBe(1)
  await command($, 'clear')
  await prompt($)
  await w.clock.advance(2_000)
  expect(await inbox($)).toEqual(NONE)
})

test('what this session finished is read as the person opens it, also while other work of it runs on', async ($, on) => {
  const surfaces: string[] = []
  const desktop = app([])
  desktop.rows = [row('local_me', 'working')]
  const w = world(on, { surfaces, app: desktop })
  await start($)
  await prompt($)
  await $.turn.start({ text: 'go', turnId: 'a' })
  await turn($, w, MINUTE, { tasks: [task('w1', 'workflow')] })
  expect(w.json(MINE)).toMatchObject({ detail: 'Answered, 1 workflow still running' })
  await w.clock.advance(MINUTE)
  expect(w.json(goneOf('local_me'))).toBeUndefined()

  surfaces.push('desktop')
  await attach($)
  await w.clock.settle()
  expect(w.json(goneOf('local_me'))).toEqual({ at: START + MINUTE, mark: null })
})

test('what it finished on screen is read as the person leaves it, not as the session ends', async ($, on) => {
  const w = world(on, { surfaces: ['desktop'], app: app([]) })
  await start($)
  await turn($, w, MINUTE)
  await detach($, 'end')
  await w.clock.advance(MINUTE)
  expect(w.json(goneOf('local_me'))).toBeUndefined()
  await detach($)
  await w.clock.settle()
  expect(w.json(goneOf('local_me'))).toEqual({ at: START + MINUTE, mark: null })
})

test('what it finished stays where the app counts it as unread, having opened or left it by itself', async ($, on) => {
  const surfaces: string[] = []
  const desktop = app([])
  desktop.rows = [row('local_me', 'unread')]
  const w = world(on, { surfaces, app: desktop })
  post(w, 'local_me', 'done', 5 * MINUTE)
  await start($)
  // The session on screen was archived: the app moves on to this one, and waits for the person to look at it.
  surfaces.push('desktop')
  await attach($)
  await w.clock.settle()
  expect(w.json(goneOf('local_me'))).toBeUndefined()

  // Its next turn ends while they are in another program, and a click on a notification opens another session.
  desktop.rows = [row('local_me', 'idle')]
  await turn($, w, MINUTE)
  await w.clock.advance(MINUTE)
  desktop.rows = [row('local_me', 'unread')]
  await detach($)
  await w.clock.settle()
  expect(w.json(goneOf('local_me'))).toBeUndefined()
})

test('what it finished is read as the person leaves it, also where the app does not answer', async ($, on) => {
  const desktop = app([])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await turn($, w, MINUTE)
  desktop.isDown = true
  await detach($)
  await w.clock.advance(2_000)
  expect(w.json(goneOf('local_me'))).toEqual({ at: START + MINUTE, mark: null })
})

test('finished work that waits stays as the person leaves it, by the last mark where the app does not answer', async ($, on) => {
  const desktop = app([])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await turn($, w, MINUTE)
  desktop.rows = [row('local_me', 'needs_input')]
  await w.clock.advance(REFRESH)
  desktop.isDown = true
  await detach($)
  await w.clock.advance(2_000)
  expect(w.json(goneOf('local_me'))).toBeUndefined()
})

test('what it finishes just after the person has left is not read, however long the app takes to answer', async ($, on) => {
  const desktop = app([], { takesMs: 1_000 })
  desktop.rows = [row('local_me', 'working')]
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await w.clock.advance(MINUTE)
  await detach($)
  desktop.takesMs = undefined
  await turn($, w, 100, { durationMs: MINUTE })
  await w.clock.advance(2_000)
  expect(w.json(MINE)).toMatchObject({ kind: 'done', isCleared: false })
  expect(w.json(goneOf('local_me'))).toBeUndefined()
})

test('a terminal’s finished work is read as its session is opened on a phone', async ($, on) => {
  const w = world(on, { env: { HOME: '/Users/tester' } })
  await start($, true)
  await turn($, w, MINUTE)
  expect(w.json(CLI)).toMatchObject({ kind: 'done', isCleared: false })
  await attach($, 'mobile')
  await w.clock.settle()
  expect(w.json(goneOf('cli_abc'))).toEqual({ at: START + MINUTE, mark: null })
})

const HELD: [string, 'done' | 'input' | 'error', Record<string, unknown>, string][] = [
  ['a dialog', 'input', {}, 'needs_input'],
  ['a question', 'done', { isAsk: true, detail: 'Merge it into main?' }, 'idle'],
  ['finished work that waits, as the app says', 'done', {}, 'needs_input'],
  ['a stop', 'error', { detail: 'Stopped: Usage limit reached' }, 'idle'],
  ['finished work of a session that has failed since', 'done', {}, 'failed'],
]
for (const [name, kind, extra, mark] of HELD) {
  test(`${name} stays as the person opens this session and leaves it again`, async ($, on) => {
    const desktop = app([])
    desktop.rows = [row('local_me', mark)]
    const w = world(on, { surfaces: ['desktop'], app: desktop })
    post(w, 'local_me', kind, 5 * MINUTE, extra)
    await start($)
    await attach($)
    await w.clock.settle()
    await detach($)
    await w.clock.settle()
    expect(w.json(goneOf('local_me'))).toBeUndefined()
    expect(w.json(MINE)).toMatchObject({ isCleared: false })
  })
}

test('an answer here ends the mark that this session’s row was put away under; the end of its process does not', async ($, on) => {
  const desktop = app([])
  desktop.rows = [row('local_me', 'needs_input')]
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  on('tool.call', async () => {
    await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
    return { result: {} }
  })
  const cleared = { at: START - 5 * MINUTE, mark: 'needs_input' }
  post(w, 'local_me', 'done', 5 * MINUTE)
  w.put(goneOf('local_me'), cleared)
  await start($)
  await w.clock.settle()
  expect(await inbox($)).toEqual(NONE)
  await $.session.end({ reason: 'other', sessionId: 'abc' } as never)
  expect(w.json(goneOf('local_me'))).toEqual(cleared)

  // The next question may come before the app is asked again: it is listed all the same.
  await prompt($)
  await w.clock.settle()
  expect(w.json(goneOf('local_me'))).toEqual({ ...cleared, mark: null })
  await w.clock.advance(3 * REFRESH)
  expect((await inbox($)).needs.length).toBe(1)

  // So with a dialog that is answered.
  await command($, 'clear')
  expect(w.json(goneOf('local_me')).mark).toBe('needs_input')
  await $.tool.call({ tool: 'Bash', command: 'deploy' })
  await w.clock.settle()
  expect(w.json(goneOf('local_me')).mark).toBe(null)
})

test('filling in a form here ends the mark that this session’s row was put away under, while its call goes on', async ($, on) => {
  const desktop = app([])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  const rest = held()
  on('tool.call', async () => {
    await $.classic.Elicitation({ mcp_server_name: 'srv', message: 'Which one?', mode: 'form' })
    await rest.promise
    return { result: {} }
  })
  await start($)
  const asking = $.tool.call({ tool: 'mcp__srv__ask' } as never)
  desktop.rows = [row('local_me', 'needs_input')]
  await w.clock.advance(2 * REFRESH)
  expect((await inbox($)).needs).toEqual(['local_me | Has a form for you to fill in | billing · just now'])
  await command($, 'clear')
  expect(w.json(goneOf('local_me')).mark).toBe('needs_input')
  await $.classic.ElicitationResult({ mcp_server_name: 'srv', mode: 'form', action: 'accept' })
  await w.clock.settle()
  expect(w.json(goneOf('local_me')).mark).toBe(null)
  rest.release()
  await asking
})

test('the app is asked while somebody has the session open, and at once as they open it', async ($, on) => {
  const surfaces: string[] = []
  const w = world(on, { surfaces, app: app([row('local_x', 'unread')]) })
  await start($)
  await w.clock.advance(2 * MINUTE)
  const lists = () => w.asked.filter(one => one === 'list_sessions').length
  expect(lists()).toBe(0)
  expect(await inbox($)).toEqual(NONE)

  surfaces.push('desktop')
  await attach($)
  await w.clock.settle()
  expect(lists()).toBe(1)
  expect((await inbox($)).finished.length).toBe(1)
  await w.clock.advance(MINUTE)
  expect(lists()).toBe(5)
  // Sessions on the list need no question of their own.
  expect(w.asked.filter(one => one.startsWith('get_session local_'))).toEqual([])

  surfaces.pop()
  await w.clock.advance(MINUTE)
  expect(lists()).toBe(5)
})

test('a terminal session asks the app nothing', async ($, on) => {
  const w = world(on, { surfaces: ['terminal'], env: { HOME: '/Users/tester' }, app: app([row('local_x', 'idle')]) })
  post(w, 'local_x', 'done', 5 * MINUTE)
  await start($, true)
  await w.clock.advance(MINUTE)
  expect(w.asked).toEqual([])
  expect((await inbox($)).finished).toEqual(['local_x | api · 6m ago · ran 1m 0s'])
})

test('sessions with a row that the app’s list leaves out are asked for by themselves', async ($, on) => {
  const others = Array.from({ length: 60 }, (_, i) => row(`local_n${i}`, 'idle'))
  const archived = row('local_archived', 'idle', { isArchived: true })
  const desktop = app([...others, archived, row('local_far', 'needs_input'), row('local_read', 'idle')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  for (const id of ['local_far', 'local_read', 'local_archived', 'local_deleted']) post(w, id, 'done', 5 * MINUTE)
  post(w, 'local_replied', 'done', 5 * MINUTE, { isCleared: true })
  post(w, 'local_ancient', 'done', 30 * HOUR)
  await start($)
  await w.clock.settle()
  expect(w.asked.filter(one => one.startsWith('get_session local_')).sort()).toEqual([
    'get_session local_archived',
    'get_session local_deleted',
    'get_session local_far',
    'get_session local_read',
  ])
  expect(await inbox($)).toEqual({
    needs: ['local_far | Waits for your answer | api · 5m ago · ran 1m 0s'],
    finished: [],
  })
  expect(w.json(goneOf('local_archived'))).toEqual({ at: START - 5 * MINUTE })
  expect(w.json(goneOf('local_deleted'))).toEqual({ at: START - 5 * MINUTE })
  expect(w.json(goneOf('local_read'))).toEqual({ at: START - 5 * MINUTE, mark: null })
})

test('a session whose answer names no mark is not asked for once more by itself', async ($, on) => {
  const w = world(on, { surfaces: ['desktop'], app: app([row('local_x')]) })
  post(w, 'local_x', 'done', 5 * MINUTE)
  await start($)
  await w.clock.advance(2 * REFRESH)
  expect(w.asked.filter(one => one === 'list_sessions').length).toBeGreaterThan(1)
  expect(w.asked.filter(one => one === 'get_session local_x')).toEqual([])
})

test('views that open while the app is being asked do not ask it again', async ($, on) => {
  const surfaces: string[] = []
  const w = world(on, { surfaces, app: app([], { takesMs: 1_000 }) })
  await start($)
  surfaces.push('desktop')
  await attach($)
  await attach($)
  await w.clock.advance(3_000)
  expect(w.asked.filter(one => one === 'list_sessions').length).toBe(1)
})

test('a list with a note below it, an empty one and odd rows in it are all read', async ($, on) => {
  const odd = [
    row('local_noted', 'needs_input'),
    { sessionId: 'local_bare', state: 'needs_input' },
    { sessionId: '../../evil', state: 'needs_input' },
    { sessionId: 'local_web', title: 'local_web', state: 'needs_input', link: 'https://example.com/' },
    { sessionId: 'local_odd', title: 'local_odd', state: 'asleep' },
    null,
    'local_text',
  ]
  const desktop = app([], {
    list: { isError: false, text: `${JSON.stringify(odd, null, 2)}\n\n12 more sessions are not shown ] } [.` },
  })
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await w.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const text = (await ui.findAll({ type: 'Text' })).map(node => node.text)
  expect(text.slice(0, 2)).toEqual(['Sessions waiting', '3'])
  expect(text).toContain('A session')
  await ui.press({ key: 'local_web' })
  await ui.press({ key: 'local_bare' })
  await ui.unmount()
  expect(w.opened.map(one => one.argv[1])).toEqual([linkOf('local_web'), linkOf('local_bare')])

  delete desktop.list
  await w.clock.advance(REFRESH)
  expect(await inbox($)).toEqual(NONE)
})

test('a dialog’s row left over from before a reload gives way to the finished one', async ($, on) => {
  const w = world(on)
  post(w, 'local_me', 'input', MINUTE, { detail: 'Wants to run a command' })
  await start($)
  await turn($, w, MINUTE)
  expect(w.json(MINE)).toMatchObject({ kind: 'done', isCleared: false })
})

// ---- An answer that ends on a question

const NOTE = 'mcp__ccd_turn__wrap_up'
const note = ($: Engine, input: Record<string, unknown>) =>
  $.tool.call({ tool: NOTE, recap: 'Built it.', ...input } as never)
const LONG = 'Should the export keep the old column names for the reports that read them, or switch to the new ones everywhere?'

const QUESTIONS: [string, Record<string, unknown>, string][] = [
  ['in its own words', { ask: 'Merge it into main?', blocked: true }, 'Merge it into main?'],
  ['with the flag as a word', { ask: ' Merge it into main?\nOr wait?', blocked: 'true' }, 'Merge it into main?'],
  ['with no words of its own', { blocked: true }, 'Waits for your answer'],
  ['cut to a row’s length', { ask: LONG, blocked: true }, `${LONG.slice(0, 99)}…`],
]
for (const [name, input, detail] of QUESTIONS) {
  test(`work that stops at a question pings and waits, ${name}`, async ($, on) => {
    const w = world(on, { named: { title: 'local_me' } })
    on('tool.call', () => ({ result: {} }))
    await start($)
    await note($, input)
    await turn($, w, MINUTE)
    expect(w.played).toEqual(['sounds/attention.wav'])
    expect(w.json(MINE)).toMatchObject({ kind: 'done', isAsk: true, detail, durationMs: MINUTE })
    expect((await inbox($)).needs[0]).toContain(detail)

    // It dies with neither the session nor its row, only with an answer.
    await $.session.end({ reason: 'other', sessionId: 'abc' } as never)
    expect(w.json(MINE)).toMatchObject({ isCleared: false })
    await prompt($)
    await w.clock.settle()
    expect(w.json(MINE)).toMatchObject({ isCleared: true })
  })
}

test('a closing note that leaves nothing open, fails or is a subagent’s changes nothing', async ($, on) => {
  const w = world(on)
  on('tool.call', (_, e) => ((e as { ask?: string }).ask === 'refused' ? { result: 'no', isError: true } : { result: {} }) as never)
  await start($)
  const notes = [
    { ask: 'Want me to add tests?' },
    { ask: 'Want me to add tests?', blocked: false },
    { ask: 'refused', blocked: true },
    { ask: 'Which one?', blocked: true, agentId: 'a1' },
  ]
  for (const input of notes) {
    await note($, input)
    await turn($, w, MINUTE)
    expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null })
    expect(w.json(MINE).isAsk).toBeUndefined()
  }
  // The last note of a turn is the one that counts.
  await note($, { ask: 'Which one?', blocked: true })
  await note($, { recap: 'Found it myself.' })
  await turn($, w, MINUTE)
  expect(w.played).toEqual(Array.from({ length: 5 }, () => 'sounds/done.wav'))
})

test('a question is its own turn’s, and a reply typed over that turn answers it', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  await start($)
  await note($, { ask: 'Which one?', blocked: true })
  await turn($, w, MINUTE, { reason: 'aborted' })
  await $.turn.start({ text: 'go', turnId: 'b' })
  await turn($, w, MINUTE)
  await note($, { ask: 'Which one?', blocked: true })
  await prompt($, 'composer', { text: 'The first', turnId: 'b' })
  await turn($, w, MINUTE)
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/done.wav'])
})

test('a quick turn that ends on a question stays quiet, as a quick answer does', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  await start($)
  await note($, { ask: 'Which one?', blocked: true })
  await turn($, w, 5_000)
  expect(w.played).toEqual([])
  expect(w.json(MINE)).toBeUndefined()

  // Finished work that is listed stays as it is.
  await $.turn.start({ text: 'go', turnId: 'b' })
  await turn($, w, MINUTE)
  const done = w.json(MINE)
  await w.clock.advance(MINUTE)
  await $.turn.start({ text: 'and?', turnId: 'c' })
  await note($, { ask: 'Which one?', blocked: true })
  await turn($, w, 5_000)
  expect(w.json(MINE)).toEqual(done)
  expect(w.played).toEqual(['sounds/done.wav'])
})

test('a question the session comes to by itself pings at once, while other work runs on', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  const other = [task('w1', 'workflow'), task('w2', 'workflow')]
  await start($)
  await prompt($)
  await $.turn.start({ text: 'go', turnId: 'a' })
  await turn($, w, MINUTE, { tasks: other })
  expect(w.played).toEqual(['sounds/done.wav'])

  // The first report comes minutes later, and the turn that takes it in is short.
  await w.clock.advance(3 * MINUTE)
  await prompt($, 'task-notification', { text: '<task-id>w1</task-id> done' })
  await $.turn.start({ text: 'report', turnId: 'b' })
  await note($, { ask: 'Drop the old table?', blocked: true })
  await turn($, w, 4_000, { tasks: other.slice(1) })
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/attention.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', isAsk: true, detail: 'Drop the old table?' })
})

test('a quick question to the person who just typed stays quiet while other work runs on', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  const other = [task('w1', 'workflow')]
  await start($)
  await prompt($)
  await $.turn.start({ text: 'go', turnId: 'a' })
  await turn($, w, MINUTE, { tasks: other })
  await prompt($)
  await $.turn.start({ text: 'and?', turnId: 'b' })
  await note($, { ask: 'Which one?', blocked: true })
  await turn($, w, 4_000, { tasks: other })
  expect(w.played).toEqual(['sounds/done.wav'])
})

test('a question right behind an answer is no echo of it', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  await start($)
  await turn($, w, MINUTE)
  await note($, { ask: 'Which one?', blocked: true })
  await turn($, w, 2_000, { durationMs: 20_000 })
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/attention.wav'])
})

test('a question nobody has answered stands, whatever the session finishes meanwhile', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  const own = async (kind: 'task-notification' | 'sdk', reason: 'answer' | 'error' = 'answer') => {
    await w.clock.advance(MINUTE)
    await prompt($, kind, { text: '<task-id>w1</task-id> done' })
    await $.turn.start({ text: 'report', turnId: kind })
    await turn($, w, 20_000, { reason })
  }
  const stands = { kind: 'done', isAsk: true, detail: 'Drop the old table?', isCleared: false }
  await start($)
  await prompt($)
  await $.turn.start({ text: 'go', turnId: 'a' })
  await note($, { ask: 'Drop the old table?', blocked: true })
  await turn($, w, MINUTE, { tasks: [task('w1', 'workflow')] })
  expect(w.json(MINE)).toMatchObject(stands)

  // The other work ends, and then the app sends a follow-up.
  await own('task-notification')
  await own('sdk')
  expect(w.json(MINE)).toMatchObject({ ...stands, at: w.clock.now() })
  expect(w.played).toEqual(['sounds/attention.wav', 'sounds/done.wav', 'sounds/done.wav'])

  // Its row put away, there is only the finished work to tell of.
  w.put(goneOf('local_me'), { at: w.clock.now() })
  await own('sdk')
  expect(w.json(MINE)).toMatchObject({ kind: 'done', detail: null })
  expect(w.json(MINE).isAsk).toBeUndefined()
})

test('a stop says why, whatever question stood before it', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  await start($)
  await note($, { ask: 'Which one?', blocked: true })
  await turn($, w, MINUTE)
  await prompt($, 'sdk')
  await turn($, w, MINUTE, { reason: 'error' })
  expect(w.json(MINE)).toMatchObject({ kind: 'error', detail: 'Stopped: an error' })
  expect(w.json(MINE).isAsk).toBeUndefined()
})

test('a question that the reports of other work repeat pings as it comes up and once all is over', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  const agents = ['a1', 'a2', 'a3', 'a4'].map(id => task(id, 'subagent'))
  await start($)
  await prompt($)
  await $.turn.start({ text: 'go', turnId: 'a' })
  await turn($, w, MINUTE, { tasks: agents })
  const asked: number[] = []
  for (const [i, { id }] of agents.entries()) {
    await w.clock.advance(MINUTE)
    await prompt($, 'task-notification', { text: `<task-id>${id}</task-id> done` })
    await $.turn.start({ text: 'report', turnId: id })
    await note($, { ask: 'Which one?', blocked: true })
    await turn($, w, 4_000, { tasks: agents.slice(i + 1) })
    expect(w.json(MINE)).toMatchObject({ isAsk: true, detail: 'Which one?' })
    asked.push(w.json(MINE).at)
  }
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/attention.wav', 'sounds/attention.wav'])
  expect(new Set(asked).size).toBe(2)
})

test('a question whose row was cleared stays quiet while the reports of other work repeat it', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  const agents = ['a1', 'a2', 'a3'].map(id => task(id, 'subagent'))
  const report = async (id: string, left: typeof agents) => {
    await w.clock.advance(MINUTE)
    await prompt($, 'task-notification', { text: `<task-id>${id}</task-id> done` })
    await $.turn.start({ text: 'report', turnId: id })
    await note($, { ask: 'Which one?', blocked: true })
    await turn($, w, 4_000, { tasks: left })
  }
  await start($)
  await prompt($)
  await $.turn.start({ text: 'go', turnId: 'a' })
  await turn($, w, MINUTE, { tasks: agents })
  await report('a1', agents.slice(1))
  await command($, 'clear')
  await report('a2', agents.slice(2))
  expect(w.played).toEqual(['sounds/done.wav', 'sounds/attention.wav'])
})

test('the row of a question that waits asks what the session asked last, also in a turn too short to ping', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  const followUp = async (ask: string) => {
    await w.clock.advance(5 * MINUTE)
    await prompt($, 'sdk', { text: 'CI failed' })
    await $.turn.start({ text: 'CI failed', turnId: ask })
    await note($, { ask, blocked: true })
    await turn($, w, 9_000)
  }
  await start($)
  await note($, { ask: 'Merge it into main?', blocked: true })
  await turn($, w, MINUTE)
  const first = w.json(MINE)
  await followUp('A test is flaky. Skip it?')
  expect(w.json(MINE)).toEqual({ ...first, detail: 'A test is flaky. Skip it?' })
  expect(w.played).toEqual(['sounds/attention.wav'])

  // Put away, it stays away.
  await command($, 'clear')
  await followUp('Or fix it first?')
  expect(await inbox($)).toEqual(NONE)
  expect(w.played.length).toBe(1)
})

// A message that is not the person's own typing, as the app passes it on: to a session at rest, or to a running turn.
const pass = ($: Engine, origin: Record<string, string>, text: string, turnId?: string) =>
  $.prompt.submit({ text, wait: false, isMeta: true, origin, ...(turnId === undefined ? {} : { turnId }) } as never)
const tell = ($: Engine, from: string, turnId?: string, text = 'Yes, merge it') =>
  pass(
    $,
    { kind: 'peer' },
    `<cross-session-message from="${from}" from-name="Lead">\n${text}\n</cross-session-message>`,
    turnId,
  )

const ANSWERS: [string, ($: Engine, turnId?: string) => Promise<unknown>, Partial<AppRow>, boolean][] = [
  ['from the session that started this one', ($, id) => tell($, 'local_lead', id), {}, true],
  ['from a chat channel', ($, id) => pass($, { kind: 'channel', server: 'chat' }, 'Yes, merge it', id), {}, true],
  ['from a session that this one was parted from', ($, id) => tell($, 'local_lead', id), { detached: true }, false],
  ['from any other session', ($, id) => tell($, 'local_helper', id, 'Shall "local_lead" merge it?'), {}, false],
]
for (const [name, answer, extra, isOver] of ANSWERS) {
  test(`a message ${name} ${isOver ? 'answers a question' : 'leaves a question standing'}`, async ($, on) => {
    const desktop = app([])
    desktop.rows = [row('local_me', 'working', { parentSessionId: 'local_lead' })]
    const w = world(on, { app: desktop })
    on('tool.call', () => ({ result: {} }))
    await start($)
    await note($, { ask: 'Merge it into main?', blocked: true })
    await turn($, w, MINUTE)
    desktop.rows = [row('local_me', 'needs_input', { parentSessionId: 'local_lead', ...extra })]
    await answer($)
    await w.clock.settle()
    expect(w.json(MINE)).toMatchObject({ isAsk: true, isCleared: isOver })
    await $.turn.start({ text: 'Yes, merge it', turnId: 'b' })
    await turn($, w, 2 * MINUTE)
    expect(w.json(MINE)).toMatchObject({ kind: 'done', isCleared: false, detail: isOver ? null : 'Merge it into main?' })

    // Or while the turn that asks still runs.
    await $.turn.start({ text: 'go on', turnId: 'c' })
    await note($, { ask: 'Tag it as well?', blocked: true })
    await answer($, 'c')
    await turn($, w, 2 * MINUTE)
    expect(w.json(MINE)).toMatchObject({ kind: 'done', isCleared: false, detail: isOver ? null : 'Tag it as well?' })
  })
}

test('the message that starts this session’s process again answers its question', async ($, on) => {
  const desktop = app([], { isAway: true })
  desktop.rows = [row('local_me', 'needs_input', { parentSessionId: 'local_lead' })]
  const w = world(on, { app: desktop })
  post(w, 'local_me', 'done', HOUR, { detail: 'Merge it into main?', isAsk: true })
  await start($)
  // The app's tools are connected only after the start, and the message is taken in after that.
  await w.clock.advance(1_000)
  desktop.isAway = false
  await tell($, 'local_lead')
  await $.turn.start({ text: 'Yes, merge it', turnId: 'b' })
  await turn($, w, 2 * MINUTE)
  expect(w.json(MINE)).toMatchObject({ kind: 'done', isCleared: false, detail: null })
  expect(w.json(MINE).isAsk).toBeUndefined()
})

test('what the session asks after such a message counts, however long the app takes', async ($, on) => {
  const desktop = app([], { takesMs: 1_000 })
  desktop.rows = [row('local_me', 'working', { parentSessionId: 'local_lead' })]
  const w = world(on, { app: desktop })
  on('tool.call', () => ({ result: {} }))
  await start($)
  await $.turn.start({ text: 'go', turnId: 'a' })
  await note($, { ask: 'Merge it into main?', blocked: true })
  await tell($, 'local_lead', 'a')
  await note($, { ask: 'Tag it as well?', blocked: true })
  await w.clock.advance(3_000)
  delete desktop.takesMs
  await turn($, w, MINUTE)
  expect(w.json(MINE)).toMatchObject({ isAsk: true, detail: 'Tag it as well?' })
})

test('a message from the session that started this one leaves a dialog up', async ($, on) => {
  const desktop = app([])
  desktop.rows = [row('local_me', 'working', { parentSessionId: 'local_lead' })]
  const w = world(on, { app: desktop })
  on('tool.call', () => ({ result: {} }))
  await start($)
  await w.clock.settle()
  post(w, 'local_me', 'input', 0, { detail: 'Wants to run a command' })
  await tell($, 'local_lead')
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'input', isCleared: false })

  // Also where the turn has noted a question of its own by then.
  await $.turn.start({ text: 'go', turnId: 'a' })
  await note($, { ask: 'Merge it into main?', blocked: true })
  await tell($, 'local_lead', 'a')
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'input', isCleared: false })
})

test('a question that comes while a background agent’s dialog is open is listed after it', async ($, on) => {
  const w = world(on)
  const dialog = held()
  on('tool.call', async (_, e) => {
    if (String(e.tool) === NOTE) return { result: {} }
    await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {} })
    await dialog.promise
    return { result: {} }
  })
  await start($)
  const asking = $.tool.call({ tool: 'Bash', command: 'deploy' })
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'input', detail: 'Wants to run a command' })
  await note($, { ask: 'Which one?', blocked: true })
  await turn($, w, MINUTE, { tasks: [task('a1', 'subagent')] })
  dialog.release()
  await asking
  await w.clock.settle()
  expect(w.json(MINE)).toMatchObject({ kind: 'done', isAsk: true, detail: 'Which one?', isCleared: false })
})

// ---- The pane opens where the person is looking

const SHOWN: [string, { surfaces: string[]; app?: App; env?: Record<string, string> }, boolean][] = [
  ['in the main pane', { surfaces: ['desktop'], app: app([row('local_x', 'unread')]) }, true],
  ['in a window that is minimized', { surfaces: ['desktop'], app: app([row('local_x', 'unread')], { shownIn: 'the main pane (minimized or hidden)' }) }, true],
  ['where the app will not say', { surfaces: ['desktop'], app: { rows: [row('local_x', 'unread')] } }, true],
  ['in a terminal', { surfaces: [], env: { HOME: '/Users/tester' } }, true],
  ['nowhere', { surfaces: [], app: app([row('local_x', 'unread')]) }, false],
  ['behind another one', { surfaces: ['desktop'], app: app([row('local_x', 'unread')], { shownIn: 'not on screen' }) }, false],
  ['under an expanded pane', { surfaces: ['desktop'], app: app([row('local_x', 'unread')], { shownIn: 'split pane 1 (behind an expanded pane)' }) }, false],
]
for (const [name, how, isOpened] of SHOWN) {
  test(`news of another session ${isOpened ? 'opens' : 'does not open'} the inbox of one shown ${name}`, async ($, on) => {
    const w = world(on, how)
    await start($, how.env !== undefined)
    await w.clock.advance(4_000)
    post(w, 'local_x', 'done', 0)
    // At its next look for news, that is: they may go on any moment.
    await w.clock.advance(2_000)
    expect(w.panes).toEqual(isOpened ? ['chime-inbox'] : [])

    // It is no news any more once the person comes to look.
    await w.clock.advance(8_000)
    how.surfaces.splice(0, 9, 'desktop')
    if (how.app !== undefined) how.app.shownIn = 'the main pane'
    await attach($)
    await w.clock.advance(20_000)
    expect(w.panes.length).toBe(isOpened ? 1 : 0)
  })
}

for (const [name, how] of [
  ['in the app', { surfaces: ['desktop'], app: app([]) }],
  ['in a terminal', { env: { HOME: '/Users/tester' } }],
] as const) {
  test(`what this session finishes or asks itself opens no pane in it, ${name}`, async ($, on) => {
    const w = world(on, how as never)
    on('tool.call', () => ({ result: {} }))
    await start($, 'env' in how)
    await turn($, w, MINUTE)
    await note($, { ask: 'Which one?', blocked: true })
    await turn($, w, MINUTE)
    await w.clock.advance(4_000)
    expect(w.panes).toEqual([])
  })
}

// How long after the finish the person moves on, and when this session looks for news next, counted from the finish.
for (const [leftMs, pollMs] of [[100, 500], [500, 1_700], [1_000, 100], [1_300, 1_700]] as const) {
  test(`what the person watched finish opens no pane in the session they go to: ${leftMs} ms, ${pollMs} ms`, async ($, on) => {
    const surfaces: string[] = []
    const w = world(on, { surfaces, app: app([row('local_x', 'working')], { takesMs: 40 }) })
    await start($)
    await w.clock.advance(6_000 - pollMs)
    const doneAt = w.clock.now()
    post(w, 'local_x', 'done', 0)
    await w.clock.advance(leftMs)
    surfaces.push('desktop')
    await attach($)
    // The app closes the other view 400 ms later, and that session takes up to 1.5 s to ask it: its row is read.
    await w.clock.advance(400 + 1_450)
    w.put(goneOf('local_x'), { at: doneAt, mark: null })
    await w.clock.advance(10_000)
    expect(await inbox($)).toEqual(NONE)
    expect(w.panes).toEqual([])
  })
}

test('news they did not watch opens the pane there all the same', async ($, on) => {
  const surfaces: string[] = []
  const w = world(on, { surfaces, app: app([row('local_x', 'working'), row('local_y', 'working')]) })
  await start($)
  await w.clock.advance(4_500)
  post(w, 'local_y', 'input', 0, { detail: 'Wants to run a command' })
  await w.clock.advance(100)
  const doneAt = w.clock.now()
  post(w, 'local_x', 'done', 0)
  await w.clock.advance(900)
  surfaces.push('desktop')
  await attach($)
  await w.clock.advance(400)
  w.put(goneOf('local_x'), { at: doneAt, mark: null })
  await w.clock.advance(4_000)
  expect(w.panes).toEqual(['chime-inbox'])
})

test('what they watched finish opens no pane there beside an older row either', async ($, on) => {
  const surfaces: string[] = []
  const desktop = app([row('local_x', 'working'), row('local_y', 'unread')], { takesMs: 40 })
  const w = world(on, { surfaces, app: desktop })
  await start($)
  await w.clock.advance(1_000)
  post(w, 'local_y', 'done', 0)
  await w.clock.advance(4_500)
  const doneAt = w.clock.now()
  post(w, 'local_x', 'done', 0)
  await w.clock.advance(100)
  surfaces.push('desktop')
  await attach($)
  await w.clock.advance(400 + 700)
  w.put(goneOf('local_x'), { at: doneAt, mark: null })
  await w.clock.advance(10_000)
  expect((await inbox($)).finished.length).toBe(1)
  expect(w.panes).toEqual([])
})

test('news just before the person goes on to another session opens the pane where they still are', async ($, on) => {
  const surfaces: string[] = []
  const w = world(on, { surfaces, app: app([row('local_x', 'working')], { takesMs: 40 }) })
  await start($)
  surfaces.push('desktop')
  await attach($)
  await w.clock.advance(5_900)
  post(w, 'local_x', 'done', 0)
  await w.clock.advance(500)
  expect(w.panes).toEqual(['chime-inbox'])
})

test('a pane that the person closes just after they came stays closed until there is more news', async ($, on) => {
  const surfaces: string[] = []
  const w = world(on, { surfaces, app: app([row('local_x', 'unread'), row('local_y', 'working')]) })
  // Open here since they were here last.
  const open = [{ id: 'chime-inbox', title: 'Sessions waiting', isShown: true, isFocused: false, isPlaced: true }]
  on('ui.panes', () => ({ value: open }))
  await start($)
  await w.clock.advance(4_500)
  surfaces.push('desktop')
  await attach($)
  post(w, 'local_x', 'done', 0)
  await w.clock.advance(1_600)
  expect((await inbox($)).finished.length).toBe(1)
  open.pop()
  await w.clock.advance(10_000)
  expect(w.panes).toEqual([])

  post(w, 'local_y', 'done', 0)
  await w.clock.advance(2_000)
  expect(w.panes).toEqual(['chime-inbox'])
})

test('news opens the pane within 4 s, though the clock was set back since the person came', async ($, on) => {
  let backMs = 0
  on('clock.*', async (_, e, next) => {
    const found = await next(e)
    return 'value' in found && typeof found.value === 'number' ? { value: found.value - backMs } : found
  })
  const surfaces: string[] = []
  const w = world(on, { surfaces, app: app([row('local_x', 'unread')]) })
  await start($)
  await w.clock.advance(20 * MINUTE)
  surfaces.push('desktop')
  await attach($)
  await w.clock.advance(MINUTE)
  backMs = 10 * MINUTE
  post(w, 'local_x', 'done', backMs)
  await w.clock.advance(4_000)
  expect(w.panes).toEqual(['chime-inbox'])
})

for (const meanwhile of ['the person goes on', 'the news is read'] as const) {
  test(`no pane opens where ${meanwhile} while the app says where this session is shown`, async ($, on) => {
    const surfaces = ['desktop']
    const w = world(on, { surfaces, app: app([row('local_x', 'working')], { takesMs: 1_000 }) })
    await start($)
    await w.clock.advance(5_900)
    const doneAt = w.clock.now()
    post(w, 'local_x', 'done', 0)
    await w.clock.advance(500)
    if (meanwhile === 'the news is read') w.put(goneOf('local_x'), { at: doneAt, mark: null })
    else {
      surfaces.pop()
      await detach($)
    }
    await w.clock.advance(10_000)
    expect(w.panes).toEqual([])
  })
}

test('a pane that the engine refuses stops nothing', async ($, on) => {
  const desktop = app([row('local_x', 'unread'), row('local_y', 'unread')])
  const w = world(on, { surfaces: ['desktop'], app: desktop, isPaneRefused: true })
  await start($)
  for (const [i, id] of ['local_x', 'local_y'].entries()) {
    await w.clock.advance(4_000)
    post(w, id, 'done', 0)
    await w.clock.advance(4_000)
    expect(w.panes.length).toBe(i + 1)
  }
  expect((await inbox($)).finished.length).toBe(2)
})

test('rows that only the app tells of, or that were read elsewhere, open nothing', async ($, on) => {
  const desktop = app([])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await w.clock.settle()
  desktop.rows.push(row('local_card', 'needs_input', { lastActivityAt: at(START + 5_000) }))
  desktop.rows.push(row('local_quick', 'unread', { lastActivityAt: at(START + 5_000) }))
  await w.clock.advance(REFRESH)
  const shown = await inbox($)
  expect([shown.needs.length, shown.finished.length]).toEqual([1, 1])
  expect(w.panes).toEqual([])
})

test('Open keeps a row that waits for an answer, and clears the others once the app has switched', async ($, on) => {
  const exit = { code: 1 }
  const w = world(on, {
    surfaces: ['desktop'],
    exit,
    app: app([row('local_card', 'needs_input'), row('local_ask', 'needs_input'), row('local_stop', 'failed'), row('local_done', 'unread')]),
  })
  post(w, 'local_ask', 'done', 5 * MINUTE)
  post(w, 'local_stop', 'error', 6 * MINUTE, { detail: 'Stopped: Usage limit reached' })
  post(w, 'local_done', 'done', 7 * MINUTE)
  await start($)
  await w.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const ids = ['local_card', 'local_ask', 'local_stop', 'local_done']
  const drawn = async () => {
    const found = await Promise.all(ids.map(key => ui.find({ key })))
    return ids.filter((_, i) => found[i] !== undefined)
  }
  // `open` fails: nothing was switched to, so nothing goes.
  for (const key of ids) await ui.press({ key })
  expect(await drawn()).toEqual(ids)
  exit.code = 0
  for (const key of ids) await ui.press({ key })
  expect(await drawn()).toEqual(['local_card', 'local_ask'])
  await ui.unmount()
  expect(w.opened.length).toBe(8)
  expect(w.json(goneOf('local_done'))).toEqual({ at: START - 7 * MINUTE, mark: 'unread' })
  expect(w.json(goneOf('local_ask'))).toBeUndefined()
})

test('Open on a terminal’s row keeps it while it waits', async ($, on) => {
  const w = world(on, { surfaces: ['desktop'], app: app([]) })
  post(w, 'cli_wait', 'input', 5 * MINUTE, { link: null, detail: 'Has a plan for you to approve' })
  post(w, 'cli_done', 'done', 6 * MINUTE, { link: null })
  await start($)
  await w.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'cli_wait' })
  await ui.press({ key: 'cli_done' })
  await ui.unmount()
  expect(w.opened).toEqual([])
  expect(await inbox($)).toEqual({ needs: ['cli_wait | Has a plan for you to approve | api · 5m ago'], finished: [] })
})

// ---- What else the inbox must keep right

test('a mark asked for before a post last changed says nothing of it', async ($, on) => {
  const desktop = app([row('local_x', 'needs_input'), row('local_y', 'needs_input')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  post(w, 'local_x', 'input', 5 * MINUTE, { detail: 'Wants to run a command' })
  post(w, 'local_y', 'done', 5 * MINUTE)
  await start($)
  await w.clock.advance(4_000)
  expect((await inbox($)).needs.length).toBe(2)

  // One dialog is approved and its turn ends; the other's question gets a reply, which keeps the row's time.
  post(w, 'local_x', 'done', 0)
  post(w, 'local_y', 'done', 0, { at: START - 5 * MINUTE, isCleared: true })
  await w.clock.advance(2_000)
  expect(await inbox($)).toEqual({ needs: [], finished: ['local_x | api · just now · ran 1m 0s'] })

  // The app is a little behind on the reply.
  desktop.rows = [row('local_me', 'idle'), row('local_x', 'unread'), row('local_y', 'needs_input')]
  await w.clock.advance(10_000)
  expect((await inbox($)).needs).toEqual([])
})

test('a row put away without a mark does not hide what its session asks after a reply', async ($, on) => {
  const w = world(on, { surfaces: ['desktop'], app: app([row('local_x', 'needs_input')]) })
  post(w, 'local_x', 'done', 5 * MINUTE, { isCleared: true, isAsk: true, detail: 'Merge it into main?' })
  w.put(goneOf('local_x'), { at: START - 5 * MINUTE })
  await start($)
  await w.clock.settle()
  expect((await inbox($)).needs).toEqual(['local_x | Needs your input | web · 3m ago'])
})

test('only a side chat that waits takes the mark off the session it belongs to', async ($, on) => {
  const w = world(on, {
    surfaces: ['desktop'],
    app: app([
      // A session of its own that another one started: both wait.
      row('local_child', 'needs_input', { startedBy: 'local_first' }),
      row('local_first', 'needs_input'),
      // A side chat with nothing to answer, beside a session that waits.
      row('local_side', 'idle', { sideChat: true, startedBy: 'local_second' }),
      row('local_second', 'needs_input'),
    ]),
  })
  await start($)
  await w.clock.settle()
  const shown = (await inbox($)).needs.map(line => line.split(' ')[0]).sort()
  expect(shown).toEqual(['local_child', 'local_first', 'local_second'])
})

test('before the app’s tools are connected, turns are posted and posts listed as ever', async ($, on) => {
  const w = world(on, { surfaces: ['desktop'], app: app([row('local_x', 'idle')], { isAway: true }) })
  post(w, 'local_x', 'done', 5 * MINUTE)
  await start($)
  await w.clock.settle()
  await turn($, w, MINUTE)
  expect(w.played).toEqual(['sounds/done.wav'])
  expect(w.json(MINE)).toMatchObject({ kind: 'done', isCleared: false })
  expect((await inbox($)).finished).toContain('local_x | api · 6m ago · ran 1m 0s')
})

test('a finished session that waits for an answer has the icon of one that needs the person', async ($, on) => {
  const w = world(on, { surfaces: ['desktop'], app: app([row('local_x', 'needs_input')]) })
  post(w, 'local_x', 'done', 5 * MINUTE)
  await start($)
  await w.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const drawn = JSON.stringify(await ui.drawn())
  await ui.unmount()
  expect(drawn).toContain('"Needs your input"')
  expect(drawn).not.toContain('"Finished"')
})

test('a card waits since it got its mark, whatever else its session does', async ($, on) => {
  const desktop = app([row('local_card', 'needs_input')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  await start($)
  await w.clock.settle()
  desktop.rows = [row('local_me', 'idle'), row('local_card', 'needs_input', { lastActivityAt: at(START + 14_000) })]
  await w.clock.advance(REFRESH)
  expect((await inbox($)).needs).toEqual(['local_card | Needs your input | web · 3m ago'])
})

test('where no mark is known, this session’s own row is in its own pane, as in 0.4.0', async ($, on) => {
  const w = world(on, { surfaces: ['terminal'], env: { HOME: '/Users/tester' } })
  await start($, true)
  await turn($, w, MINUTE)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'cli_abc' }))?.text).toBe('Open')
  await ui.unmount()
})

test('a session that waits is listed as far down as the 50th newest', async ($, on) => {
  const others = Array.from({ length: 49 }, (_, i) => row(`local_n${i}`, 'idle'))
  const w = world(on, { surfaces: ['desktop'], app: app([...others, row('local_card', 'needs_input')]) })
  await start($)
  await w.clock.settle()
  expect((await inbox($)).needs).toEqual(['local_card | Needs your input | web · 3m ago'])
})

test('posts that are too many to ask about in one go are asked about in turn', async ($, on) => {
  const others = Array.from({ length: 50 }, (_, i) => row(`local_n${i}`, 'idle'))
  const kept = Array.from({ length: 10 }, (_, i) => row(`local_k${i}`, 'unread'))
  const w = world(on, {
    surfaces: ['desktop'],
    app: app([...others, ...kept, row('local_old', 'idle', { isArchived: true })]),
  })
  for (const one of [...kept, row('local_old')]) post(w, one.sessionId, 'done', 5 * MINUTE)
  await start($)
  await w.clock.advance(2 * REFRESH)
  expect(w.json(goneOf('local_old'))).toEqual({ at: START - 5 * MINUTE })
})

test('a mark holds when the app misses one answer on a session that is not on its list', async ($, on) => {
  const others = Array.from({ length: 50 }, (_, i) => row(`local_n${i}`, 'idle'))
  const desktop = app([...others, row('local_x', 'needs_input')])
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  post(w, 'local_x', 'done', 5 * MINUTE)
  await start($)
  await w.clock.settle()
  expect((await inbox($)).needs.length).toBe(1)
  desktop.mute = ['local_x']
  await w.clock.advance(REFRESH + 4_000)
  expect((await inbox($)).needs).toEqual(['local_x | Waits for your answer | api · 5m ago · ran 1m 0s'])
})

test('an error that does not say a session is gone leaves its row', async ($, on) => {
  const others = Array.from({ length: 50 }, (_, i) => row(`local_n${i}`, 'idle'))
  const w = world(on, {
    surfaces: ['desktop'],
    app: app([...others, row('local_x', 'unread')], {
      refused: { local_x: 'MCP tools are not available while another account is active in Claude.' },
    }),
  })
  post(w, 'local_x', 'done', 5 * MINUTE)
  await start($)
  await w.clock.advance(REFRESH)
  expect(w.json(goneOf('local_x'))).toBeUndefined()
  expect((await inbox($)).finished).toEqual(['local_x | api · 5m ago · ran 1m 0s'])
})

test('an app that hangs holds a finished turn’s row up for two seconds, and is asked again', async ($, on) => {
  const desktop = app([row('local_x', 'idle')], { isDown: true })
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  post(w, 'local_x', 'done', 5 * MINUTE)
  await start($)
  await w.clock.advance(MINUTE)
  await stop($)
  const ending = $.turn.complete({ answer: 'Done.', durationMs: MINUTE, isAborted: false, turnId: 'a', reason: 'answer' } as never)
  await w.clock.settle()
  expect(w.played).toEqual(['sounds/done.wav'])
  await w.clock.advance(2_000)
  expect(w.json(MINE)).toMatchObject({ kind: 'done', isCleared: false })
  await ending

  desktop.isDown = false
  await w.clock.advance(REFRESH + 4_000)
  expect(await inbox($)).toEqual(NONE)
})

test('the pane that news opens does not take the keyboard', async ($, on) => {
  const w = world(on, { surfaces: ['desktop'], app: app([]) })
  await start($)
  await w.clock.advance(4_000)
  post(w, 'local_x', 'done', 0)
  await w.clock.advance(4_000)
  await command($, '')
  expect(w.panes).toEqual(['chime-inbox', 'chime-inbox, focused'])
})

test('a post that was read elsewhere or replied to before this copy saw it opens nothing', async ($, on) => {
  const w = world(on, { surfaces: ['desktop'], app: app([row('local_read', 'needs_input'), row('local_told', 'needs_input')]) })
  await start($)
  await w.clock.advance(30_000)
  post(w, 'local_read', 'done', 25_000)
  w.put(goneOf('local_read'), { at: w.clock.now() - 25_000, mark: null })
  post(w, 'local_told', 'done', 25_000, { isCleared: true })
  await w.clock.advance(4_000)
  expect((await inbox($)).needs.length).toBe(2)
  expect(w.panes).toEqual([])
})

test('with the option off, news opens no pane but is listed', { options: { autoOpenInbox: false } }, async ($, on) => {
  const w = world(on, { surfaces: ['desktop'], app: app([]) })
  await start($)
  await w.clock.advance(4_000)
  post(w, 'local_x', 'done', 0)
  await w.clock.advance(4_000)
  expect((await inbox($)).finished.length).toBe(1)
  expect(w.panes).toEqual([])
})

test('Open says so when it cannot switch, and where a terminal’s session is', async ($, on) => {
  const w = world(on, { surfaces: ['desktop'], app: app([row('local_x', 'unread')]), exit: { code: 1 } })
  post(w, 'local_x', 'done', 5 * MINUTE)
  post(w, 'cli_x', 'done', 6 * MINUTE, { link: null })
  await start($)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'local_x' })
  await ui.press({ key: 'cli_x' })
  await ui.unmount()
  expect(w.toasts).toEqual([
    "Couldn't switch to local_x. Open it from the sidebar.",
    'cli_x runs in a terminal; switch to it there.',
  ])
})

test('a mark counts from the asking, not from an answer that came late', async ($, on) => {
  const desktop = app([row('local_x', 'needs_input')], { takesMs: 1_200 })
  const w = world(on, { surfaces: ['desktop'], app: desktop })
  post(w, 'local_x', 'input', 5 * MINUTE, { detail: 'Wants to run a command' })
  await start($)
  await w.clock.advance(4_000)
  // Approved and done while the app is still answering for the time before.
  await w.clock.advance(REFRESH - 4_000 + 500)
  post(w, 'local_x', 'done', 0)
  desktop.rows = [row('local_me', 'idle'), row('local_x', 'working')]
  await w.clock.advance(5_000)
  expect(await inbox($)).toEqual({ needs: [], finished: ['local_x | api · just now · ran 1m 0s'] })
})

for (const [name, env, footer] of [
  ['in the app', undefined, 'Rows clear once you read or answer them, a terminal’s when you reply there.'],
  ['in a terminal', { HOME: '/Users/tester' }, 'Rows clear when you reply.'],
] as const) {
  test(`the pane says how its rows clear ${name}`, async ($, on) => {
    const w = world(on, env === undefined ? {} : { env })
    post(w, 'local_x', 'done', MINUTE)
    await start($)

    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    const lines = (await ui.findAll({ type: 'Text' })).map(node => node.text)
    await ui.unmount()

    expect(lines.filter(line => line.startsWith('Rows clear'))).toEqual([footer])
  })
}
