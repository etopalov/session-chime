export type EntryKind = 'done' | 'input' | 'error'

/** One session's latest ping, as ~/.claude/session-chime/sessions/<id>.json holds it. */
export type Entry = {
  id: string
  title: string
  cwd: string
  kind: EntryKind
  at: number
  durationMs: number
  isCleared: boolean
  link: string | null
  /**
   * What the row says beyond its kind: what a waiting session wants ("Wants to run a command"), why a session
   * stopped ("Stopped: You've hit your weekly limit"), or what still runs after an answer ("Answered, 1 workflow
   * still running"); null when there is nothing to add.
   */
  detail?: string | null
  /** Set on finished work that ended on a question: it waits for the person's answer, which `detail` puts in words. */
  isAsk?: boolean
}

/** What the desktop app's sidebar shows of a session, as its session list names it. */
export type Mark = 'needs_input' | 'failed' | 'unread' | 'working' | 'idle'

/** A row of the inbox: a session's latest ping, and the mark of the app's that it is listed under, if any. */
export type Row = Entry & { mark?: Mark }

/** The waiting rows, newest first, and the time their ages were drawn at. */
export type Inbox = { entries: Row[]; now: number }

export type Prefs = { isMuted: boolean; volume: number }

declare module 'claude-code' {
  interface PluginState {
    'session-chime': { inbox: Inbox; prefs: Prefs; title: string }
  }
}
