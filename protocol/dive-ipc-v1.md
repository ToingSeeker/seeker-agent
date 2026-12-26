# Seeker Dive IPC, version 1

The contract between SEEKER's Dive runtime (Node, `src/dive/native-client.mjs`) and the Seeker Dive companion
(Swift, `native/SeekerDive`). The machine-readable message list is `dive-ipc-v1.schema.json`; this file says
how the channel behaves.

## Roles

- **Node** owns the user's intent, the model, the tools, policy (what may run, what is asked) and the history.
- **The companion** owns what is on screen now, focus, the physical mouse and keyboard, and the immediate stop.
  It checks again at the moment of dispatch: an action that Node authorized is still refused when the session
  is paused, the user has taken over, the intent revision moved on, or the action expired.
- A model's output reaches the companion only as a typed step (`input.act`), never as a script.

## Transport

- A Unix domain socket at `~/.seeker/dive/native.sock`. The folder is `0700`, the socket `0600`.
- The companion is the server. At start it writes a fresh random token (32 bytes, hex) to
  `~/.seeker/dive/native.token` (`0600`), replacing the old one, then listens.
- Every connection's peer must run as the same user (`getpeereid`); others are closed at once.
- One client at a time. A second connection gets `{"ok":false,"error":{"code":"busy"}}` and is closed.
- Framing: one JSON object per line, UTF-8, `\n` terminated. Lines from Node are at most 256 KiB; longer ones
  close the connection. Lines from the companion may be up to 16 MiB (a frame).
- The first message must be `hello` with the token. Anything else, or a wrong token, closes the connection.

## Envelopes

Request (Node → companion):

```json
{ "v": 1, "id": "n-12", "type": "capture.frame", "payload": { } }
```

- `id` is unique per connection. An `id` seen before is answered with error `duplicate_message` and not run.
- `input.act` also carries `payload.actionId`, unique per session (`duplicate_action` otherwise).

Response (companion → Node), exactly one per request:

```json
{ "v": 1, "re": "n-12", "ok": true, "result": { } }
{ "v": 1, "re": "n-12", "ok": false, "error": { "code": "takeover", "message": "…" } }
```

Event (companion → Node), unsolicited:

```json
{ "v": 1, "event": "user.stop", "at": 435812.4, "payload": { } }
```

`at` is the companion's monotonic clock in milliseconds (`ProcessInfo.systemUptime * 1000`). Node never compares
it with its own clock; it uses it for spans inside the companion.

## Coordinates

All positions are **screen points** in the global display space with the origin at the top-left of the main
display (the space CGEvent uses; y grows downward). A frame says its `scale`: image pixels per point. Node turns
the model's picture pixels into points; the companion never sees picture pixels.

## Stop and takeover

- Stop (the panel's Stop, the menu bar, the hotkey) and takeover (physical mouse or keyboard input while a step
  is running or queued) pause the session inside the companion **before** the event is sent: every later
  `input.act` is refused with `paused` until Node sends `session.resume`.
- Synthetic events the companion posts carry `eventSourceUserData = 0x5EEC_D1FE`; a listen-only event tap tells
  them from physical input.
- Losing the client (socket closed) stops the session: capture, audio and the input lease end.

## Requests

| type | payload | result |
|---|---|---|
| `hello` | `token, client, clientVersion, protocolVersion` | `companionVersion, protocolVersion, pid, capabilities{capture,ax,input,audio,speech}, permissions{screen,accessibility,microphone,speech}` |
| `session.start` | `sessionId, mode, scope{displayId?}, fps?` | `display{id,x,y,w,h,scale}` |
| `session.stop` | — | `stopped: true` |
| `session.intent` | `intentRevision` | `intentRevision` |
| `session.resume` | `intentRevision` | `paused: false` |
| `session.mode` | `mode` | `mode` |
| `state.get` | — | `mouse{x,y}, app, bundleId, pid, screen{w,h}, displays[{id,x,y,w,h,scale,main}], locked, paused, capture{running,fps,lastFrameAgeMs}` |
| `capture.frame` | `maxSide, quality, zoom?{x,y,w,h}, ifChangedSince?` | `frameId, capturedAt, ageMs, displayId, pointsW, pointsH, width, height, scale, changed, changedRegions?, jpeg?` |
| `ax.snapshot` | `max, budgetMs, elements` | `version, app, bundleId, pid, window?, focus?, elements[], partial, cached, ageMs, axError?` |
| `input.act` | `actionId, intentRevision, ttlMs?, step, expect?{bundleId?,app?}` | `mouse{x,y}, postMs` |
| `wait.until` | `predicate, timeoutMs` | `met, waitedMs, reason?` |
| `ui.status` | `text, tone, state, mode, actions, maxSteps, model, provider` | — |
| `ui.highlight` | `x,y,w,h, label, kind, ttlMs` | — |
| `ui.clear` | — | — |
| `ui.approval` | `approvalId, title, app, rows[{label,value}], warning, ttlMs` | — (answer comes as `approval.decision`) |
| `ui.approval.cancel` | `approvalId` | — |
| `ui.timeline` | `item{id, at, kind, text}` | — |
| `ui.metrics` | `spans{capture,ax,model,input,verify}` (ms, P50 of the session) | — |
| `ui.transcript` | `partial?` or `final?` | — |
| `ui.config` | `models[], model, provider, local` | — |
| `audio.listen` | `on, locale` | `listening` |
| `permissions.request` | `kind: screen|accessibility|microphone|speech` | `granted` |

`frameId` grows only when ScreenCaptureKit delivers a changed frame. With `ifChangedSince` equal to the newest
`frameId`, `changed` is false and `jpeg` is left out. `ageMs` is how old the newest frame is when answered.

`ax.snapshot` never returns the value of a secure text field. `partial: true` means the walk hit `max` or
`budgetMs`; `cached: true` means no AX call was made (the cache was valid).

`input.act` steps (`step.kind`): `move{x,y}`, `click{x,y,clicks,button}`, `drag{x,y,tx,ty}`, `scroll{x,y,dx,dy}`,
`type{text}` (a `\n` presses Return), `press{key, code?, modifiers[]}` (`modifiers` of `cmd shift option ctrl`).
`type`, and `press` of a character without cmd/ctrl, are refused with `secure_field` when the focused element is
an `AXSecureTextField`.

`wait.until` predicates: `{kind:"frontApp", bundleId?|app?}`, `{kind:"frameChange", region?}`,
`{kind:"stable", quietMs}`, `{kind:"focusChange"}`. `timeoutMs` is capped at 10000.

## Error codes

`bad_request`, `unauthorized`, `busy`, `duplicate_message`, `duplicate_action`, `no_session`, `paused`, `takeover`,
`stale_revision`, `expired`, `wrong_app`, `secure_field`, `no_capture`, `not_trusted`, `timeout`, `internal`.

## Events

| event | payload |
|---|---|
| `user.stop` | `source: panel|menu|hotkey` |
| `user.pause` / `user.resume` | — |
| `user.intent` | `text, mode` (typed in the composer while idle) |
| `user.steer` | `text` (typed while working) |
| `user.mode` | `mode` |
| `takeover` | `source: mouse|keyboard` |
| `approval.decision` | `approvalId, approved` |
| `speech.partial` / `speech.final` | `text` |
| `speech.level` | `db` |
| `speech.error` | `message` |
| `capture.status` | `running, reason?` |
| `permission.changed` | `screen, accessibility, microphone, speech` |
| `screen.locked` | `locked` |
| `session.ended` | `reason` |

## Standalone start

When the menu bar's Start Dive is pressed and no client is connected, the companion runs the command in
`~/.seeker/dive/companion.json` (`{"command": ["/path/to/node", "/path/to/seeker.mjs"]}`, written by SEEKER each
time it attaches) with the arguments `dive-host --task <text> --mode <mode>`, plus `--model <provider>:<model>` when
a model is picked in the popover's Model menu (that dive only; SEEKER's settings are not changed). That headless
runtime connects back as the client. Without the file, the popover says to run `seeker dive` once.

The Model menu is filled by running the same command with `dive-models`, which prints one JSON line:
`{"current": "<provider>:<model>", "providers": [{"id", "label", "local", "models": ["<name>"]}]}` — every provider
that answers without a question (a running local server, a cloud provider with a key, the Claude Code login).
