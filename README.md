# pi-queue-steer

[![CI](https://github.com/tmustier/pi-queue-steer/actions/workflows/ci.yml/badge.svg)](https://github.com/tmustier/pi-queue-steer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A visible steering and follow-up timeline for [Pi](https://github.com/earendil-works/pi-mono).

Queue instructions while the agent works. Steering stays in a blue next-turn box. Follow-ups stay in a yellow after-this-run box beneath it. Both lanes remain independent first-in, first-out queues and keep Pi’s delivery timing.

Move into any row to edit it. The selected row becomes the live Pi editor, with its cursor, wrapping, paste handling, autocomplete and custom-editor behaviour intact.

## Demo

![Looping demonstration of steering and follow-up queues while Pi continues working](assets/pi-queue-steer-demo.gif)

## Install

Install the latest published version:

```bash
pi install npm:@tmustier/pi-queue-steer
```

Or install from GitHub:

```bash
pi install git:github.com/tmustier/pi-queue-steer
```

Pin the current release:

```bash
pi install git:github.com/tmustier/pi-queue-steer@v0.2.2
```

Then start a new Pi session or run `/reload`.

Try a local checkout for one session:

```bash
pi -e ./index.ts
```

## Controls

For an Option-free route, add these bindings to Pi’s `<agent-dir>/keybindings.json` and run `/reload`:

```json
{
  "$schema": "https://pi.dev/schemas/keybindings.schema.json",
  "app.message.followUp": ["ctrl+q", "alt+enter"],
  "app.message.dequeue": ["f6", "alt+up"]
}
```

Pi configuration replaces an action’s defaults, so the arrays deliberately retain the existing `Alt` bindings. The extension matches the action IDs rather than terminal escape sequences. With that example active:

| Context | Key | Action |
|---|---|---|
| Agent working | `Enter` | Steer with an ordinary message; run a registered extension command immediately through Pi |
| Agent working | `Ctrl+Q` or `Option+Enter` | Add a visible follow-up for after the run |
| Agent idle | `Ctrl+Q` or `Option+Enter` | Submit now, like regular `Enter`; there is no active run to follow up |
| Queue visible | `F6` or `Option+Up` | Select the most recently queued row |
| Editing a row | `F6` or `Option+Up` | Keep the current draft and move to the previous visual row |
| Editing a row | `F8` or `Option+Down` | Keep the current draft and move to the next visual row |
| Editing a row | Type normally | Edit directly inside the selected row |
| Editing a row | `Option+X` | Mark the selected row for removal; save deletes it, a second press restores it |
| Editing a row | `F7` or `Option+T` | Move the selected row to the other lane when saved |
| Editing a row | `Enter`, `Ctrl+Q` or `Option+Enter` | Save all row edits without changing any other row’s lane |
| Editing a row | Configured `app.interrupt` (`Escape` by default) | Cancel the session and roll back all unsaved row edits |
| Empty composer, follow-up queued | `Enter` | Promote the oldest follow-up to steering now |
| Queue paused after an abort | `Enter` | Resume from the next steering row, or the next follow-up |
| Agent working, queue visible | Configured `app.interrupt` | Abort the run and pause both visible lanes |

`F7` and `F8` are edit-only aliases; outside queue editing they are forwarded to the previously installed editor. `Option+Down`, `Option+X` and `Option+T` remain available. The extension does not claim `Ctrl+T` or `Ctrl+X`, which retain Pi’s thinking-toggle and message-copy behavior.

A small additive widget below the editor always shows the effective follow-up and row-selection bindings. While editing it shows previous, next, the selected row’s exact lane direction, removal, save and configured cancel keys. It does not replace Pi’s footer or another extension’s footer.

## Delivery semantics

A row is **queued** while it remains in a colored box: it is session-local, editable and absent from the transcript. After it leaves the box, an ordinary message row is handed to Pi and recorded as a normal user message; a command row is handed to command dispatch and may add no literal user message. Delivery is a handoff to Pi, not proof that a command or model run later succeeds.

The extension keeps Pi’s 2 delivery classes:

- steering reaches the current run at Pi’s next safe turn boundary
- automatic compaction holds delivery only while compaction is active; steering resumes at the next boundary even if the run continues making tool calls
- follow-ups wait until the run finishes
- the blue steering box remains above the yellow follow-up box
- each lane keeps its own first-in, first-out order
- Pi’s `one-at-a-time` and `all` settings apply independently at active-run delivery boundaries

The extension hands ordinary messages back to Pi’s native queues only when their delivery boundary arrives. They remain visible and editable before that point, then Pi records them as normal user messages. Command rows instead enter Pi’s command-dispatch path when idle. Queue ownership is TUI-only; RPC, JSON and print-mode input pass through unchanged.

## Prompt templates and Agent Skills

Queued `/do-less this code`, `/skill:bro` and `/bro` rows stay short and editable, then expand when delivered. `/bro` is shorthand for `/skill:bro` unless a built-in, prompt or extension already uses that name. Template arguments and images are preserved; unknown slash input remains ordinary text.

On Pi 1.5.0 and later, text-only invocations found in the current extension-command registry stay short and editable, then dispatch through Pi's public `sendUserMessage(..., { expandPromptTemplates: true })` path when they reach the idle queue head. Unknown slash input remains ordinary text; image-bearing command text is delivered as a message so attachments are never discarded.

## Command rows

Text-only rows are command rows when they are `/compact`, `/compact <instructions>`, `/reload`, or an invocation from Pi's current registered extension-command list. Classification happens from the current session registry at render and dispatch time, so a command is never guessed from an earlier session. A row with image attachments remains a normal message even if its text matches a command, so attachments are never discarded. Command rows dispatch the Pi command instead of becoming an LLM message:

- the configured `app.message.followUp` key while the agent works (`Ctrl+Q` or `Option+Enter` in the example) queues the command in follow-up order instead of letting Pi execute it before the input event
- plain `Enter` leaves registered extension commands to Pi, even while streaming or compacting: `/yank` + `Enter` opens its picker now; `/retro` + the follow-up key queues it for later
- a command row dispatches only once the agent is idle; rows behind it wait — so `/compact` followed by `continue` compacts first and delivers `continue` after compaction completes
- a registered command that starts no Pi turn releases the next row; a command that immediately starts a turn leaves later rows to normal Pi scheduling
- `/reload` runs Pi’s built-in reload; committed rows queued behind it retain their IDs, lanes, attachments and pause state across the runtime swap
- idle `/compact` uses Pi’s public compaction API; queued rows resume when compaction completes, fails or is cancelled
- `/reload` submitted while the agent works or tracked compaction runs stays queued instead of showing Pi’s built-in wait warning
- `Enter` on `/compact` while the agent works uses Pi’s public compaction API and holds visible rows until compaction settles
- ordinary messages submitted during compaction remain in Pi’s native queue and can run before extension-owned command rows after compaction finishes
- the same follow-up action on a command while the agent is idle follows Pi’s immediate command path instead of creating a still-editable queue row
- command arguments are preserved exactly after command-name matching; no command text is shell-evaluated
- command rows show a `⚙` marker and pause, resume and edit like any other row; editing a row into or out of command form just works

## Editing semantics

- `F6`/`Option+Up` starts at the row you queued most recently
- `F6`/`Option+Up` and `F8`/`Option+Down` then move through the entire visible timeline in both directions
- saving never changes a row’s lane implicitly; `F7`/`Option+T` re-lanes the selected row explicitly, and it joins the tail of its new lane on save
- a re-laned row previews inside its destination box before the save commits it
- `Option+X` marks the selected row for removal; save deletes it, and the configured interrupt key or a second `Option+X` restores it
- a selected row becomes the real editor without a nested composer frame
- one editing session can hold drafts for several rows
- the configured interrupt key restores every row from the session snapshot, including removal marks and lane toggles
- saving an empty text-only row removes it
- image-only rows survive text clearing; `Option+X` removes them
- an unrelated composer draft is stashed and restored when editing ends

A touched head row is pinned until you save or cancel. In `one-at-a-time` mode, later rows do not block the head. In `all` mode, editing any row holds that whole lane at active-run delivery boundaries.

## Abort and recovery

Aborting a run pauses both visible lanes. This prevents a follow-up from starting immediately after the abort.

Press `Enter` on the empty composer to resume. A synchronous handoff or preflight failure returns the affected batch to the front of its lane.

Queue state, pause state and edit drafts are session-local. They never enter the Pi transcript or persistent session data. A `/reload` runtime swap carries committed rows and pause state through a short in-process handoff; unsaved edit drafts do not cross the swap.

## Public API limits

Pi 1.5.0 is the minimum host for queued registered commands because it adds public `sendUserMessage(..., { expandPromptTemplates: true })` command dispatch. Older hosts retain the safe pre-existing behavior: discovered extension-command text is not handed to the model and pauses for editing or removal.

Pi’s public `sendUserMessage` API is fire-and-forget. The extension restores synchronous dispatch failures and preflight/expansion failures without reordering, but Pi does not expose command success or later asynchronous input rejection to extensions. Inferring rejection from queue timing could duplicate a delayed successful handoff, so the extension does not do that. Dispatch acceptance therefore promises ordering, not successful completion of arbitrary command work.

Pi also exposes queued `/reload` only through the TUI editor’s `void` submit callback. The extension prevents known busy and compaction conflicts and restores trailing rows on a successful runtime swap, but Pi cannot acknowledge or reject that submit back to the extension.

If an `all`-mode lane stays pinned until the agent settles, saving from idle starts the new run with the lane head, then delivers the remaining rows in FIFO order at the next native boundary. The public API has no atomic idle-to-native-queue batch operation, so this restart cannot be one native batch.

## Editor composition

pi-queue-steer wraps the active Pi editor. It does not replace Pi’s input model.

For display, it extracts the live editor’s text and cursor from the editor frame. It then places that content inside the selected queue row. Autocomplete remains below the edited text.

The extension composes with custom editors including raw-paste and pi-session-hud.

## Development

```bash
npm install
npm run ci
./test/tui-evidence.sh /tmp/pi-queue-tui-evidence
pi -e ./index.ts
```

The automated suite covers delivery, editing, command rows, resource expansion, recovery, images, editor composition, repeated reloads, real retry ordering, real manual compaction success/failure and real automatic overflow compaction. The tmux harness exercises the same paths through Pi's real TUI, including actual runtime reloads and native post-compaction input.

Development dependencies pin Pi 1.5.0 for reproducible checks. The full suite and real-TUI harness use that resolved host; see [the validation record](docs/validation.md) for exact commands and evidence.

## Security

Pi extensions run with the same system permissions as Pi. Review extension source before installing a third-party package.

## Licence

MIT. See [LICENSE](LICENSE).

This project draws on Cursor’s queue interaction. It is not affiliated with Cursor or Anysphere.
