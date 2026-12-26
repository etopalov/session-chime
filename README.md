# session-chime

A Claude Code mod that chimes when one of your sessions finishes its work or
needs you, and keeps a **Sessions waiting** inbox beside the chat so you can see
every session that's done and jump straight to it.

- **Done chime**: a soft two-note chime when a session finishes a turn that ran
  at least `minSeconds` (default 15). Time spent waiting on your answers doesn't
  count, and quick replies, interrupted turns and subagent turns stay quiet.
  When Claude answers your prompt while background agents or workflows keep
  running, it chimes for the answer (the row says "Answered, 1 workflow still
  running") and once more when that work ends. Turns the session starts by
  itself wait for the end; a long background shell chimes when it ends.
- **Needs-input ping**: a sharper double ping when a session puts a permission
  dialog, a question, or a plan approval to you, or an MCP server asks you to
  fill in a form or open a link. This one always sounds. Work that ran at least
  `minSeconds` and stops at a question in Claude's answer pings the same way
  where Claude flags the question in its closing note. Where it does not, you
  hear the done chime, and the row moves up to the ones that need you once the
  desktop app marks the session as waiting.
- **Failure ping**: the same ping when a turn stops on an error, however soon.
  The row gives the reason in Claude Code's own words ("Stopped: You've hit your
  weekly limit · resets …"). A session that keeps failing by itself pings once.
- **Inbox pane**: opens in the session you are looking at when another one
  chimes or pings (in terminals, in every open one). Sessions that need you sit
  on top as cards that say what they want ("Wants to run a command", "Has a
  question for you"), with finished work listed below, newest first. Press Open
  to jump to that session in the desktop app; a row that waits for an answer
  stays until you give one.
- **In step with the sidebar**: in the desktop app the pane follows the marks of
  the app's own sidebar. Finished work leaves once you open its session, or
  after a day. What waits for you stays as long as the sidebar shows it waiting,
  and approvals that only the app knows of, such as opening a site, are listed
  too, though without a ping. A change can take up to half a minute to show. A
  terminal session's row clears when you reply there. Where the app gives no
  marks, as in a terminal and for terminal sessions, the inbox goes by what each
  session posted in the last day. Archived and deleted sessions drop out on
  their own.
- **/chime**: `/chime` opens the inbox, `/chime test` plays both sounds,
  `/chime mute` and `/chime unmute` apply to every session,
  `/chime volume <0-200>` sets the volume, and `/chime clear` empties the inbox.

Options (`minSeconds`, `autoOpenInbox`) are in the config menu. Sessions share
the inbox through files under `~/.claude/session-chime/`. Sounds play with
`afplay`, so they work on macOS only.

## Install

At the prompt of a terminal session:

```
/plugin install session-chime --marketplace etopalov/session-chime
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in
every session).

From a shell:

```bash
claude plugin install session-chime --marketplace etopalov/session-chime
```

In the desktop app, where `/plugin` does not run: click + next to the prompt
box, then Plugins, Add marketplace with `etopalov/session-chime`, then Add
plugin.
