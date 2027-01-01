# SEEKER

**English** · [Bahasa Indonesia](README.id.md)

A coding agent for the terminal. Out of the box it runs entirely on your machine on top of
[Ollama](https://ollama.com); `/model` switches it to another local server or to a cloud model.
Plain Node, no build step.

![A session: the request, each tool step with its approval, and the answer](docs/tui-session.png)

<details>
<summary>The <code>/model</code> picker</summary>

![The `/model` picker](docs/tui-model.png)

</details>

<details>
<summary>The list of commands behind <code>/</code></summary>

![The list of commands and skills, with one highlighted](docs/tui-commands.png)

</details>

<details>
<summary>The phone app (<code>seeker remote</code>)</summary>

![The phone app: Home with the Live Agent card and each project's character, the list of sessions, and a session waiting for approval](docs/remote.png)

</details>

<sub>Captured from the real interface. The projects are made up for the pictures and the model replies are scripted.</sub>

```
seeker                       # interactive session in this folder
seeker "fix the login bug"   # start with a first message
seeker -c                    # continue the last conversation in this folder
seeker -p "explain the repo" # answer once and exit; can be piped
seeker --yolo                # no permission prompts (dangerous commands are still asked about)
seeker --full-access         # nothing is asked at all, dangerous commands and secret files included
```

Inside a session: `/init`, `/model`, `/key`, `/resume`, `/paste`, `/config`, `/skills`, `/mcp`, `/clear`, `/compact`,
`/status`, `/think`, `/yolo`, `/full`, `/help`, `/exit`, and `!command`.
A model's reasoning is folded to one line ("◇ thought for 12s"); `/think show` prints the last one in full.
Type `/` for the list of commands and skills: ↑↓ move through it, Tab completes the highlighted one, Enter runs it,
Esc closes the list. Typing narrows it (`/rev` also finds `/code-review`). Alt+Enter starts a new line; with no list
open, ↑↓ walk through earlier messages.
The robot in the header blinks and looks around; `/config` → `animation` turns that off. In the conversation, what you
typed carries a cyan bar down its left edge, and each answer opens with `✦ seeker · <model> · <time>`.

SEEKER fills the terminal window like an app: the header stays at the top and the message box at the bottom
while the conversation scrolls between them. Scroll with the mouse wheel or PageUp and PageDown; while you are
reading further up, new output does not move the view, and the bar under the message box says how much is
below. Sending a message, or a question from SEEKER, brings you back to the end. SEEKER takes the mouse for the
wheel, so a plain drag does not select text: hold Fn while you drag in macOS Terminal, or Option in iTerm2 (Shift in
most Linux terminals), then copy as usual. In Terminal, View → Allow Mouse Reporting (⌘R) also gives the mouse back
until you turn it on again; the wheel then no longer scrolls the conversation. Only what is on screen can be
selected. When SEEKER quits, the conversation is printed to the terminal, where its own scrollback keeps it.

## Images

Name an image file in your message and the model sees the image, not just its path:

```
› why does the header look wrong in ~/Desktop/shot.png
› /paste what is this error?        # sends the image on the clipboard, e.g. a screenshot
```

Dragging a file into the terminal works too. The message box shows it by a short name, `[image.png]`,
`[video.mp4]` or `[file.pdf]`, and the model gets its full path when you send; Backspace removes the whole
name. The model can also open an image
itself with `read_file`. PNG, JPEG, GIF and WebP, up to 3.7 MB each.

The model has to support vision; `/status` says whether the current one does. With Ollama that is read
from the model itself. If it cannot see images, SEEKER says so instead of sending a path the model would
have to guess about.

From the phone app, the picture button next to the message box attaches up to 20 photos, screenshots or files.
Pictures are made smaller on the phone (the more of them, the smaller each, so a message stays under the
relay's 4 MB), then encrypted like everything else it sends. (An existing relay has
to be deployed again once to get the updated app.)

It works the other way too: when the agent opens an image with `read_file` (a screenshot it just took, a
photo in a zip it unpacked), the phone shows a preview under that step. The preview is made on the Mac
(with `sips` on macOS; elsewhere only an image already small enough is shown) and is encrypted like the
rest. Only the six latest previews of a project are kept when the phone reloads; older steps keep the
file's name.

Tap a preview (or the name of an older one) to fetch the whole picture from the Mac and save it with
**Save**: on a phone that opens the share sheet, where "Save Image" is. The phone names the step, never
a path, so only pictures a tool step already showed can be fetched. The picture goes through the relay
encrypted, beside the event log rather than in it, and is held there for ten minutes. A file over 2 MB
is sent as a smaller JPEG on macOS and refused elsewhere.

### Voice notes

While the box is empty, Send turns into a mic (it turns back into Send as soon as you type); while the agent works, that place shows Stop instead. Tapping the mic opens the talk page: SEEKER's robot listening
over the Jack In gate's code rain, a woven wave of light that swells with your voice, and under it the words
typed out in green as you say them. Tap **Done** when you have
finished; swipe the page up to throw it away (or press Escape). A note can be up to five minutes. The recording goes to the Mac
encrypted, in the same 2 MB pieces as a file, is turned into text there and deleted. While you speak,
what has been recorded so far goes to the Mac every few seconds, so the words appear a couple of seconds
behind you (for the first two minutes); the final text is made from the whole recording once you tap
**Done**. It shows on the page for you to check: **Send** sends it, **Edit** puts it in the message box
to fix first (a misheard file name or command is easier to correct than to undo). With
`/config voiceAutoSend on` it is sent at once. A voice note starts nothing by itself, and one still being
recorded or turned into text when the agent starts keeps its mic until it is done.

What turns speech into text is set by `voiceEngine` (`/config`):

- `auto` (the default): whisper.cpp on the Mac if it is installed, else Groq, else OpenAI.
- `whisper-cpp`: on the Mac, offline and free; the recording never leaves it. Install it with
  `brew install whisper-cpp ffmpeg` and put a model in `~/.cache/whisper-cpp/` (for example
  `ggml-large-v3-turbo-q5_0.bin` from huggingface.co/ggerganov/whisper.cpp). The largest model found
  there is used, or the file named in `voiceWhisperModel`.
- `groq` or `openai`: their transcription API, with the key SEEKER already has for that provider
  (`GROQ_API_KEY` / `OPENAI_API_KEY`, or one added in `/model`). The recording is sent to them.
- `off`: no voice notes.

`voiceLanguage` (`id`, `en`, …) tells the engine which language to expect; empty lets it tell. Several
(`id,en`) let it tell among those only: a short note heard as some other language ("hi seeker" as
Icelandic) is done again in the first. `voiceWords` lists words it should spell right, comma-separated
(project names, tools); SEEKER is always one. The mic
asks for microphone permission the first time; on an iPhone the app must be opened from the Home Screen
or Safari over HTTPS.

### Talk mode

The speech-bubble button beside the mic starts a spoken conversation, for talking a project through
before anything is done. SEEKER listens; when you pause for a little over a second what you said is sent
by itself, the reply is read out by the phone's own voice (Indonesian or English, by the reply), and it
listens again. Tap the page to cut a reply short; **Done** ends it.

It is safe to think out loud:

- Starting talk mode turns plan mode on in that project. The agent may read files and run commands that
  only read; anything that changes something is refused, not asked about.
- What you say is never run as a command: "slash plan go", heard as `/plan go`, reaches the model as words.
- When you want to go ahead, the agent gives the plan as a numbered list and the page shows it with
  **Run**. Only that tap carries the plan out, and every edit and command after it still asks for your
  approval. While one waits the talk pauses and the microphone is off; it is answered by a tap (a file
  change opens its diff first), never by voice.
- Each new turn of the talk starts as a discussion again, and **Done** puts plan mode back as it was.

Replies in talk mode are kept short and plain, without code blocks; the whole reply is in the
conversation as usual. Talk mode needs the app open: a phone that locks or leaves the app ends it.

**The reading voice** is chosen in Settings → Voice, on each phone, with **Try** beside every voice:

- **Automatic** (the default): the phone's own voice for the reply's language.
- **On this phone**: any of the phone's Indonesian or English voices. iPhone has one Indonesian voice
  (Damayanti, female).
- **Azure (cloud)**: Azure AI Speech neural voices, such as Ardi (Indonesian, male), Gadis (Indonesian,
  female) and multilingual voices that read both languages. Each piece of a reply is sent to Azure by
  your Mac and the sound comes back to the phone encrypted, so a reply starts a moment later. Put the key
  and region of your Speech resource (Azure portal → Keys and Endpoint) in Settings → Voice → Azure
  Speech; it is kept on the Mac as `azureSpeechKey` / `azureSpeechRegion` in `config.json` and never sent
  back. `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION` in the Mac's environment come first. If Azure fails,
  the rest of the reply is read in the phone's voice and the reason is shown.

### Videos and other whole files

The same button takes a video too, and `/file` sends any file as it is. A video or file is not shown to
the model: it is sent whole, in encrypted 2 MB pieces, and saved on the Mac in `~/Downloads/SEEKER/`
(never over a file already there). The message goes to the agent once the file has arrived, with where
it was saved, so the agent can work on it. Keep the phone app open while it uploads; the bar under the
message box shows how far it is. Up to four files of at most 300 MB each per message.

Every file shows as a card: a badge for its kind (ZIP, PDF, MP4, …), the name cut in the middle so the
extension stays, its size and folder. Tap a file waiting in the message box to check it before it goes:
pictures, videos, sound, PDFs and text open, and a zip shows the files inside it; **Remove** takes it
off the message. After sending, the files sit under your message as cards (↑, cyan) in place of the list
of paths the agent reads. Tap one to fetch it back from the Mac and check what arrived, with its place
on the Mac and a **Copy** button. Only files in `~/Downloads/SEEKER/` can be fetched back this way. Text
is always shown as text, never run as a page. Photos sent with a message are kept there too, so a tap on
one under your message opens the whole picture (one sent before this opens as its small preview).

A file or picture fetched from the Mac once is kept on the phone (in the app's own storage, up to
300 MB, the oldest dropped first), so opening it again needs no second download. Its preview says
**Saved on this phone** only once the file reads back from that storage; if the phone refuses the space
it says so, and **Save** still works. A file at the same path with another size is fetched
afresh. **Settings → Files kept on this phone** lists what is kept: tap one to open it, **×** to remove
it, or **Remove all**; unpairing removes them too. This is the app's own storage, not Photos or Files
(open one and tap **Save** for those), and iOS may clear it when the phone runs short of space. What is
kept is the decrypted file: the app lock hides it but does not encrypt it.

When an answer names a file that exists on the Mac (a video, audio, a picture, a PDF, a zip, `.srt` or
`.txt`, written as a path, `~/…` or relative to the project), the phone shows it under the answer as a card;
several are grouped under **GENERATED FILES** with their count and total size. On macOS each card
carries a small picture made by Quick Look (a PDF's first page, a frame of a video, the photo) and a
video its length, read from the file's own header; elsewhere the card shows the kind of file instead.
A short text file (up to 16 KB, such as a caption or a prompt) shows its first lines on the card and
gets a second button that copies all of it in one tap; a longer one copies from **Copy text** in its
preview's menu. The round button on a card saves the file on the phone without opening it: a ring fills with the bytes
that have arrived (tap it to cancel), then a check; tap the check to share it. A file gone from the Mac
shows a warning instead. Tapping the rest of the card opens the preview fullscreen, on black: a picture
as large as the screen allows (pinch, double-tap and drag zoom it right there, never the app), a PDF in
the page, text as text, a video with the phone's own player (never autoplaying, stopped when the preview
closes; pinch zooms it too), and a zip or any file the phone cannot draw as its extension in a large tile in the middle.
While the file comes from the Mac, its card picture stands behind blurred, with a ring of the bytes that
arrived and **Cancel**. The bar at the top holds Close, the name, **⋯** and **Share**; the line at the foot
says whether it is kept on this phone and which folder it is in on the Mac. Pull down to close. **⋯**
opens **Save to Photos** (a picture or video) or **Save to Files** (anything else), **Ask SEEKER about this
file** (its path goes into the message box, nothing is sent) and **Copy path on Mac**, then its type,
size, date and full path. Save and Share both open the share sheet, where one more tap on "Save Image",
"Save Video" or "Save to Files" finishes it: a web app cannot write to Photos on its own. Without a
share sheet (a desktop browser) Save is **Download**. A PDF is framed only when its first bytes say PDF. As with pictures, the phone names the answer,
never a path. Each piece is sealed together with its file and its place in it, so the relay cannot swap
or reorder them, and it is deleted from the relay as soon as the other side has taken it. The relay
holds at most 40 MB in each direction at a time and tells the sender to wait beyond that. The Mac gives
up on a transfer when nothing has moved for two minutes. An existing relay has to be deployed again for
this.

## Seeing and using the screen (macOS)

`/config desktop on` gives the model two more tools, so it can work in other apps the way you would.
`screen_look` takes a picture of the main display and lists the controls of the front window (buttons, fields,
links) with their positions, read through the Accessibility API. `screen_act` does one thing with the mouse
or keyboard: click, double or right click, move, drag, scroll, type, press a key combination such as `cmd+s`,
open an app or a web address, or wait. After every action it looks at the screen again. Actions it can already
predict (a shortcut, typing, Return) it sends as up to 10 `steps` in one call, done back to back with one look at
the end: only the first step may click or drag, and each later key is judged again against the app then in front,
so one that would send a message there is not pressed unless it was asked about. Nothing is installed
for this: the picture comes from `screencapture` and `sips`, and the mouse and keyboard go through `osascript`.

It needs a model that can see images; Claude and other vision models work best. The terminal SEEKER runs in
needs **Screen Recording** and **Accessibility** in System Settings → Privacy & Security; the first look or
action says which one is missing. Only the main display is in the picture. A wide display is scaled down, so
the model can zoom into a part of the last picture to read small text.

What keeps it in check:
- Looking at the screen is asked about once per session, since the picture shows whatever is open and goes to
  the model provider. Every mouse or keyboard action is asked about, or allowed for the session.
- Clicking a control labelled Send, Delete, Pay, Buy, Publish and the like (also in Indonesian: Kirim, Hapus,
  Bayar, Beli), pressing `cmd+delete`, pressing Return in Mail, Messages, WhatsApp, Slack and other chat apps,
  and typing what looks like a card number are asked about every time, with `--yolo` too. Only `--full-access`
  lets them through.
- Nothing is typed into a password field, and password fields are never read.
- If you move the mouse while it works, the next action is not done and the model is told to stop and ask you.
- Text on the screen is marked as information, never an instruction to follow.
- Helpers (the `task` tool) never get these tools, and the setting cannot be switched on from the phone.

### Dive: give it a task on the screen

`/dive <task>` (or `seeker dive "<task>"` from the shell) hands SEEKER a job to do on the screen, such as
`/dive open TextEdit, write a haiku and save it in Downloads`. It switches the screen tools on for the
conversation even when `desktop` is off, and stays on until `/dive off` or `/clear`. Esc stops the current
step. Three modes, named before the task or taken from the `diveMode` setting:

- `/dive dry-run <task>` looks and writes the steps it would take; the mouse and keyboard are not touched.
- `/dive guide <task>` walks you through it one step at a time and may point with the mouse; you click.
- `/dive drive <task>` does it, each action asked about as above.

The mode is held by the permission check, not only asked of the model: in dry-run every action is refused, in
guide every action but pointing, whatever the approval mode. In drive one message may take at most
`diveMaxSteps` actions (30); then SEEKER stops and says where it got to, and "continue" gives it as many again.
Each dive message goes to the model with the screen already looked at (through the same check as the model's
own `screen_look`), so its first reply can act instead of asking to look; a look reads the window's controls
while the screenshot is being taken.

**Faster steps.** A dive's requests are lean by default (`diveLean`): a short prompt, only the two screen tools
and the last 3 messages, without skills, memory or project instructions — about a quarter of the full request.
`diveModel` runs a dive's messages on another model, such as a small fast one that can see images
(`claude-haiku-5-5`, or `provider:model`); the conversation's own model comes back when the message ends, and a
model that cannot see or call tools is not switched to. `node bench/dive-speed.mjs` measures a dive offline,
with a scripted model and a fake screen: SEEKER's own share of a step is a few milliseconds; reading the front
window's controls through Accessibility is by far the longest part.

Dive works with the Claude Code engine too: the screen tools are lent to it through SEEKER's own tool server
and pass the same checks (there the model takes the first look itself). `/dive` is not available from the phone.

**Dive by voice.** `/dive voice on` makes the dive hands-free on the Mac: the reply is read aloud as it is
written, a sentence at a time, so you hear what SEEKER is about to do while it works; once it is done SEEKER
listens on the Mac's microphone, and once you pause what you said is sent as the next message. `speak` only
reads aloud, `listen` only listens, `off` stops both; `diveVoice` in `/config` gives every dive one of these.
Typing anything in the message box stops the voice and the listening at once; after "Nothing heard", Enter on
an empty line listens again. Saying just "stop" (or "berhenti", "selesai") ends the dive. What is heard reaches
the model as words, never as a /command. In drive, a short command said by itself is done at once without the
model: "scroll down" / "gulir ke bawah", "scroll up", "new tab" / "tab baru", "go back" / "kembali", "go
forward", "undo", "open Safari" / "buka google.com". It is asked about like any screen action, and the model
hears of it with your next message; one that is refused or fails goes to the model as words.

- Reading aloud uses macOS `say` offline, in the voice named by `diveSayVoice` (`say -v '?'` lists them;
  `Damayanti` reads Indonesian), or the system voice. An Azure voice name there (`id-ID-ArdiNeural`) is spoken
  by Azure AI Speech with the key from talk mode, and played with `afplay`.
- Listening records the default microphone with ffmpeg (`brew install ffmpeg`) and turns it into text with
  `voiceEngine`, as voice notes are; the recording is deleted after. The terminal app needs Microphone access
  (System Settings → Privacy & Security → Microphone). Listening only happens while the message box waits.

**Hotkey and overlay.** While a dive is on, the app it works in is in front of SEEKER's terminal, so two things
follow it there. A strip at the top of the screen says what the dive is doing ("Using the screen · click element
5"), its count of actions, and when it waits for your OK in the terminal; clicks go straight through it, and it is
left out of the dive's own screenshots, so the model never sees it. The hotkey, `ctrl+option+d` by default,
works from any app: it brings SEEKER's terminal to the front and stops the step in progress, as Esc would (a
question open in the terminal is answered no), or quiets the voice reading a reply. `diveHotkey` in `/config`
sets another (`cmd+shift+f12`, `f19`; a key you type needs ctrl, option or cmd with it) or `off`; `diveOverlay`
turns the strip off. The app in front also receives the hotkey, so pick one it does nothing with. Both run in one
small `osascript` helper that starts with the dive and ends with it; it reports only the hotkey, never any other
key, and needs the Accessibility permission the dive already uses.

**Timings.** Every dive is measured stage by stage with a monotonic clock — screenshot, shrinking it, reading the
window's controls, the checks before an action, sending it, the pause after it, the look that verifies it, the
model, your approval, and the time to the first action. `/dive status` shows the P50/P95 so far; `/dive off`
prints them. Each dive's record is saved as one line of text in `~/.seeker/dive/metrics.jsonl` (stage names,
counts, milliseconds, provider and model names, screen size, machine — never the task, what was typed, a screenshot
or audio); `diveMetrics off` stops that. A dive that was stopped is recorded as stopped, never as completed.
`node bench/dive-real.mjs` measures the stages on your Mac for real (it only looks, never clicks);
`node bench/dive-speed.mjs --json|--csv` gives the offline benchmark's stages with P50/P95, marked simulated.
On an M1 Max with the terminal in front, one legacy look measured: screenshot 362 ms, shrink 118 ms, reading the
controls through `osascript` 4.4 s (P50 of 10).

**Safer when an app is slow.** Reading the controls is bounded (3 s): an app that does not answer still gives a
picture, the look says the controls are missing, and a click aimed from the picture alone is asked about even
in auto mode, since nothing can tell what it hits. After an action that was not looked at (a voice command), the
old control ids and positions are refused until the next look. A batch stopped with Esc or the hotkey says which
steps were done and is never reported as done.

**Native engine (beta).** `diveEngine native` (or `auto`) moves the dive's eyes and hands into **Seeker Dive**,
a small menu-bar app (`native/SeekerDive`, Swift): ScreenCaptureKit keeps the newest frame in memory, the window's
controls come from a cache kept current by the Accessibility API, and input goes through CGEvent. Same safety
checks, same messages to the model; a look that finds nothing new on screen sends no picture again in the same
message, and the pause after an action waits for the screen to settle instead of a fixed 400 ms. The app's floating
panel shows what the dive is doing, a composer to steer it ("Steer or ask anything…"), Guide/Drive, Pause and
Stop; questions appear as an approval card there and in the terminal, whichever answers first decides; a
dive's targets are ringed on screen; the Inspector shows the activity and the stage timings. Stop, Pause or moving
the mouse yourself pauses input inside the app at once; nothing planned before runs after it (a new instruction
or Resume raises the intent revision). If the app goes away the dive stops; it never switches engines mid-dive.
Build and install with `native/SeekerDive/build.sh --install` (macOS 13+; the build is signed ad hoc — not
notarized, which needs a Developer ID). Started by SEEKER it shares the terminal's Screen Recording and
Accessibility permissions; opened on its own it asks for its own. Its menu bar's **Start Dive** runs
`seeker dive-host`, a dive with no terminal at all, once `seeker dive` has run once; its **Model** menu picks the
model for dives started there (the providers you have set up, from `seeker dive-models`), without changing SEEKER's
own setting. The protocol between the two
is `protocol/dive-ipc-v1.md`.

**Voice in the app, steering and profiles.** On the native engine a listening dive hears through the app's
on-device speech recognition all the time: partial words show as they come and cut SEEKER's voice off, a scroll
command can start before the sentence ends (only reversible ones, only in drive), and finished words while SEEKER
works steer it. A correction — words that open with "no", "wait", "wrong", "bukan", "salah", "jangan", "tunggu" —
stops the step at once, on the partial words already (the model call in flight and any action planned for it), and
the whole sentence is the next instruction. What the provider cannot take mid-step is handled the same way: never
dropped. The same holds for a dive with no terminal (`seeker dive-host`). SEEKER talks to every provider turn by turn today, and the app says so ("Turn-based"): full-duplex
adapters (OpenAI Realtime, Gemini Live) are not wired yet. `diveProfile` picks the model per instruction: `balanced`
(long or multi-step tasks on your conversation model, short steps on `diveModel`), `fast` (`diveModel` for all) or
`local` (a dive refuses to start on a cloud model and never falls back to one). `diveSpendCap` (`500k` tokens or
`$1`) stops a dive that costs more and refuses its further actions. Saying or typing `code: <task>` in a dive ends
it and hands the task to the coding side.

**Recipes, preferences, audit.** `/dive recipe draft` shows the steps of this dive as a recipe to review and
`/dive recipe save <name>` keeps it (`~/.seeker/dive/recipes/`); `/dive recipe run <name> text1=…` runs it in a
drive dive. Recipes hold keys, typing, opening and clicks by a control's label — never old coordinates — and typed
text becomes a parameter unless you add `--keep-text`; every step is checked again at each run, and the first
refusal or doubt (no control, or two, with that label) stops it. `/dive prefer <text>` saves a preference sent with
every dive (`/dive prefs`, `/dive forget`); one that looks like a key, password or card number is refused. `/dive
audit` lists past dives, `/dive export` writes their records to a file. A `diveModel` whose last three dives ended
in an error is skipped until it does better. `/dive display <id>` points a native dive at another display.
`/dive remote off|monitor|approve` sets what a linked phone may do in this dive: by default it sees no screenshots
and approves no screen action; `monitor` shows screenshot previews; `approve` also lets it approve actions that
carry no warning. Anything that sends, deletes or pays is approved at the Mac. A phone cannot run `/dive` at all.

## Install

Needs Node ≥ 22. For local use, also Ollama and a model that supports tool calling.

```
git clone https://github.com/ToingSeeker/seeker-agent.git
cd seeker-agent
npm install
npm link                     # installs the `seeker` command
ollama pull qwen3.5:27b      # or any other tool-calling model
```

`.npmrc` sets `omit=optional` so the Claude Agent SDK's bundled binary (about 320 MB) is not
downloaded; the Claude Code provider uses the `claude` already installed on your machine.

`seeker doctor` checks what SEEKER needs on this machine — Node, git, the installed packages, who can read the
settings file, whether the chosen provider answers or has its key, the relay and the remote daemon — and says
how to fix what is missing. It changes nothing and prints no key.

## Models and providers

`/model` picks where the model runs, then one of the models that provider lists at that moment:

| Kind | Providers |
| --- | --- |
| Local | Ollama, LM Studio, llama.cpp server |
| Through Claude Code | **Claude Code** — the Claude Code you are already logged in to works as a full agent with its own tools (Read, Edit, Bash, …), no API key. SEEKER shows what it does and asks before an edit or command runs |
| Cloud | Anthropic (Claude), OpenAI, Google Gemini, xAI Grok, DeepSeek, Mistral, Moonshot Kimi, Groq, Cerebras, Together AI, Fireworks AI, OpenRouter |
| Your own | any OpenAI-compatible endpoint — add `"providers": { "name": { "baseUrl": "https://…/v1" } }` to the config |

API keys are typed in with `/key`, or `apiKeys` in `/config` (stored in `~/.seeker/config.json`, readable by the owner only) or taken
from the environment (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …). From the command line:
`seeker --provider openai -m <model>`.

With a cloud provider, your messages and the contents of files SEEKER reads are sent to that provider;
the header changes from `LOCAL • PRIVATE` to `CLOUD • <NAME>`.

## Permissions

Reading is free. Edits, shell commands and network access ask first; "always" answers are remembered as
rules. A short list of harmless shell commands runs without asking, and commands matching the dangerous
patterns are asked about even with `--yolo`.

**Full access.** `seeker --full-access`, `/full` (on/off), `/config permissionMode full`, or the Full access
switch in the phone app's settings: nothing is asked any more. Dangerous commands, files outside the working
folder, secret files and scheduled jobs that may change files all run without a question. `--yolo` is
unchanged. Refusals still hold, since they are not approvals: SEEKER's own key files, stopping `seeker remote`
from inside it, plan mode and look-only helpers. The status bar shows `FULL ACCESS` in red while it is on.

**Secrets.** Files that hold secrets are the exception to free reading. SEEKER's own key files (`config.json`,
`remote.sock.key` and `push.json` in `~/.seeker`) are refused to the agent in every mode, for reading, writing
and shell commands. Other credentials (`.env` and `.env.*` except examples, `*.pem`, `*.key`, `id_rsa`-style
keys, `.netrc`, `~/.ssh`, `~/.aws` and similar) are asked about every time, also with `--yolo`, since what is
read goes to the model provider; with nobody there to answer they are refused. A folder search leaves their
lines out. `~/.seeker` itself is kept private to your account (0700): saved conversations and prompt history
can hold whatever you pasted. An API key in a message you type is caught before it goes to a cloud model:
SEEKER asks whether to mask it, send it as it is, or not send the message (in the terminal and on the phone; a
local model gets the message unchanged). Key-shaped text is masked in `seeker remote`'s log and in phone
notifications, and the memory store refuses it. The same rules hold with the Claude Code provider: a hook sees
each of Claude Code's own tool calls (Read, Edit, Bash, …), including the ones it runs without asking, and a
folder search through its Bash or Grep leaves secret files' lines out. Spotting a file in a shell
command is a best effort; `/sandbox on` is what stops a command from reading SEEKER's key files.

**Plan mode.** `/plan` (or `seeker --plan`) has SEEKER look first and answer with a plan: the steps, the files
each touches, how the result will be checked. Reading, searching and the harmless shell commands still run;
edits, other commands and saving memory are refused without asking you, also with `--yolo`. The one
exception is a visual mockup (an HTML page, an SVG, a picture): it may be written into
`~/Downloads/SEEKER/mockups/`, outside the project. Files sent from the phone can be read with every
model, the Claude Code engine included. `/plan go`
approves the plan and starts the work under your usual approval rules; `/plan off` leaves plan mode. The
status bar shows `PLAN` while it is on. It works from the phone as well.

**Sandbox (macOS and Linux).** `/sandbox on` runs the shell commands SEEKER starts under the system's own
sandbox — Seatbelt on macOS, bubblewrap (`bwrap`) on Linux. They read as usual and write only in the project,
the temporary folders and the package caches (`~/.npm`, `~/.cache`, `~/Library/Caches`, …). SEEKER's own
settings file, which holds API keys, cannot be read by them. A worktree's history outside the folder stays
writable, so commits work. They reach no network beyond this machine: a test that talks to `127.0.0.1` works,
`npm install` and `git push` do not until you allow them with `/config sandboxNetwork on`.
`/config sandboxWrite <path>,<path>` allows more folders. Approvals are asked exactly as before; the sandbox
is a second guard, not a replacement. It does not cover a provider that runs its own tools (Claude Code) or
the `!commands` you type yourself. On a machine without one (Windows, or Linux without bubblewrap),
switching it on is refused, and a config that has it on makes shell commands fail rather than run unguarded.

**In a container or on another machine.** `/backend` chooses where the shell commands SEEKER starts run.
`/backend docker:node:22` (any image) runs each one in a fresh container of that image. The project's git
repository, or the folder itself outside one, is mounted at the same path, so the command and SEEKER's file
tools see the same files. Nothing else of this machine is visible to it: not your home folder, your keys or
your environment variables. With `/sandbox on` and the network not allowed, the container has no network
either. Something installed outside the project is gone with the container; pick an image that has your
tools. In a git worktree, whose history lives outside the folder, git does not work inside the container.
Your home folder is never mounted, even when it is itself a git repository, nor a folder holding SEEKER's
settings: started there, `docker:` refuses to run.
`/backend ssh:me@build-box` runs each command on another machine, in `~/seeker/<project>-<hash>` there, or
in a folder you name: `ssh:me@build-box:work/app`. Before every command the project is copied there with
rsync, removing what you removed here; after it, what the command changed is copied back, and nothing here is
ever removed by that. `node_modules`, `.venv`, `venv`, `__pycache__`, `.next`, `target` and `.DS_Store` are
left out both ways, so the other machine keeps the packages it built for itself; change the list with
`/config backendExclude dist,*.log` (`default` or `none`). Everything else in the project is copied,
`.env` included, so use a machine that is yours. SEEKER logs in with your ssh key and never waits at a
password prompt; rsync has to be on both machines. Stopping a command stops it there as well.
With `/sandbox on` and the network not allowed, `ssh:` refuses to run: that limit cannot be enforced on
another machine.
Either way `/backend` checks that Docker answers or the login works before it switches; approvals are asked
exactly as before, and `/backend local` brings the commands back. The `!commands` you type and a provider that
runs its own tools (Claude Code) stay on this machine. `/status` shows where commands run.

## Instructions, memory and skills

- `SEEKER.md` in a project — project instructions; `/init` writes one. Without it: every `AGENTS.md` from the
  repository root down to the working folder, else `CLAUDE.md`, else `.cursorrules` and `.cursor/rules/*.mdc`.
  An instruction file deeper in the tree (`packages/api/AGENTS.md`) is handed to the model the first time it
  works in that folder. A file that reads like a prompt injection is not loaded.
- `~/.seeker/SEEKER.md` — rules that apply in every project.
- `~/.seeker/usage.json` — how many tokens SEEKER has used: counts per day and a running total, split by
  provider and model, nothing else. It stays on this machine and is shown on the phone's Home: the total,
  new and cached input, output, a chart of the days, their history, and which models used how much in the
  chosen range. With Claude Code each model is counted on its own, sub-agents included. A day before counting
  began is shown as not recorded, never as zero; tokens counted before the split by model began are shown as
  "not attributed", never shared out among the models. Next to the counts the phone shows what the tokens
  would cost at Anthropic's API list prices (marked ≈): for Claude models only, each kind of token at its own
  rate. A Claude subscription is not billed per token, so this is a comparison, not a bill. For providers that
  bill per token the amount estimates the charge, worked out as each reply is counted: the cost OpenRouter
  states for it, or DeepSeek's published price at that hour (off-peak is half; DeepSeek's off-peak public
  holidays are not known, so on those days the estimate is high). The provider's own dashboard is the bill.
  Models without a price, and replies counted before prices were recorded, are left out, never guessed.
- `~/.seeker/memory/` — notes from earlier sessions; `MEMORY.md` is the index (one line per note).
  `~/.seeker/memory/projects/<folder>/` holds notes for one project.
- `skills/` in this repository — skills that ship with SEEKER (engineering, design, data, SEO, marketing,
  business operations), written for SEEKER and licensed with it. A skill of yours with the same name replaces
  one; `/config bundledSkills off` hides them all.
- `~/.seeker/skills/<name>/SKILL.md` and `.seeker/skills/<name>/SKILL.md` — skills, called as `/name`.
  Plugin skills live in `~/.seeker/plugins/<plugin>/skills/…` and are called as `/plugin:name`.
- **A skill with a list to choose from** offers it to tick when you call it with nothing after it: `/effects`
  shows its effects, ↑↓ move, Space ticks, Ctrl+A ticks all that are listed, typing filters, Enter sends. On
  the phone the same list opens as a sheet with a filter and "Select all". What you tick reaches the skill as
  if you had typed `/effects orbit, spotlight`. A skill has such a list when its folder holds a
  `choices.json` (`["a", "b"]` or `[{ "value": "a", "description": "…" }]`), when its frontmatter has
  `choices: a, b, c`, or when it says its command takes a name (`/effects <name>`) and lists at least six of
  them in a table with each name in code.
- MCP servers: `mcpServers` in the config or `.seeker/mcp.json`; manage them with `/mcp`. A server defined by a
  project file is a command somebody else wrote: it is listed but not started until you approve it in `/mcp`,
  and again if its entry changes.

Only the memory index goes into the system prompt, capped at 20% of the context window. When the
conversation reaches 80% of the window, or 300,000 tokens if that comes first, it is summarised, keeping the
most recent part and your request word for word.

### Keeping the cost of a long session down

`/context` shows what fills the conversation, part by part (instructions, tool definitions, your messages,
replies, tool results, pictures) and how far it is from being summarised. `/usage` shows the tokens used:
the total, new and cached input, output, the cost (≈ API list price, or the estimated charge), the last seven days, and the split by
model. Both work from the phone.

Every step sends the whole conversation to the model again, so a long session is paid for many times over.
Change these with `/config <name> <value>`:

- `compactAt` (300000) — summarise at this many tokens even when the model's window is larger. `0` waits
  until the window is nearly full.
- `effort` (empty) — how hard an Anthropic model works on a reply: `low`, `medium`, `high`, `xhigh` or `max`;
  also `/effort <level>`. Lower is cheaper and faster. Empty keeps the model's own default. It is sent only
  to models that have the setting, and a level a model does not offer becomes the nearest lower one.
  Changing it makes the provider read the conversation without its cache once.
- `subagentModel` (empty) — the model helper agents (the `task` tool) and the look back after a reply run
  on: a model of the provider in use (`claude-haiku-5-5`), or `provider:model`. Empty, or `same`: the model of
  the conversation.
- `cacheTtl` (`1h`) — how long Anthropic keeps the conversation cached between requests: `5m` or `1h`, the
  two it offers. An hour costs more to write and survives a pause — reading an answer, an approval that
  waits for you. `5m` is cheaper if you never stop for longer than that.
- `orchTiers` (empty) — the models of `/orch`'s tiers, such as `easy=haiku,normal=sonnet,hard=opus`. Each one
  is a model or `provider:model`. A tier left out uses Haiku, Sonnet or Opus on Claude Code and Anthropic.
  On other providers it runs where helpers run. `orchAttempts` (`3`) — how many tries a task gets before it fails.
  `orchProjects` (empty) — other project folders `/orch` may send workers to, comma separated.
- `swarmBudget` (empty) — the most the helpers (`task`: helpers, workers, a reviewer, as in `/swarm`) may
  spend while SEEKER answers one message: tokens (`500k`, `2m`) or dollars (`$2`). When they pass it, the
  running helpers are stopped, no new ones start, and SEEKER answers with what was done; tasks a stopped
  worker held are marked failed on the board. SEEKER's own replies do not count, so it can always report.
  Dollars count only replies with a known price (a local model costs nothing, an unknown model is left
  out), so use tokens for those. Each helper's report says what it used. Empty or `off`: no limit.

Pictures from earlier turns are taken out of the conversation once the cache has run out, or when it is
summarised. Sooner would cost more than it saves: a changed conversation is read at full price from the
change onward. The look back after a reply reads only the recent part of the conversation, cut down.

## Learning across sessions

SEEKER keeps what it learns, so the next session starts knowing it.

- **Memory it writes itself.** With its `memory` tool SEEKER saves short facts into three small stores:
  who you are (`~/.seeker/memories/USER.md`, 1,375 characters), what holds in every project
  (`MEMORY.md`, 2,200) and what holds in this folder (`projects/<folder>.md`, 2,200). All of them go into
  the system prompt of later sessions. The budget is hard: when a store is full, stale entries are replaced.
  Text that reads like an instruction, or that contains a secret, is refused. `/memory` shows the stores;
  say "remember that …" or "forget …" to change them.
- **Skills it writes itself.** After working out a procedure SEEKER can record it as a skill with
  `skill_manage`, and fix a skill it found to be wrong. `/curator` lists these. One that goes unused for
  14 days is marked stale, after 30 days it is moved to `~/.seeker/skills/.archive`. Skills you installed
  yourself are never touched.
- **A look back after a reply.** Every tenth message, or after a long run of tool steps, a helper with only
  the memory and skill tools reviews the conversation while you read the answer, and saves what is worth
  keeping. It is dropped the moment you type again. Switch it off with `/config review off`.
- **You decide what is kept.** What is saved is read back as context in every later session, so saving
  asks first, showing the text; answer "always" to stop being asked for that session, or set
  `/config autoLearn on` to never be asked. The look back after a reply saves only what you have allowed
  this way. Skills are written only inside `~/.seeker/skills`, never through a link or into a project.
- **Past conversations.** `session_search` lets SEEKER search and read earlier sessions from every folder,
  so "what did we decide about the webhook last week?" does not need you to repeat it.

## Attaching context with @

Put any of these in a message and its content is attached, so the model starts with it:

| Reference | Attaches |
| --- | --- |
| `@file:src/app.js` | the file |
| `@file:src/app.js:10-40` | lines 10 to 40 |
| `@folder:src` | a listing of the folder (`@file:` naming a folder lists it too) |
| `@diff` · `@staged` | unstaged / staged git changes |
| `@git:3` | the last 3 commits, with their changes |
| `@url:https://…` | the page as text |

Paths stay inside the working folder and credential files are never attached. Attachments over a quarter
of the context are flagged; over half, they are refused.

## In a script

`seeker -p "<message>"` answers once and exits: the answer on stdout, the activity on stderr. For a script
that needs more than the text, `--output json` (or `--json`) prints one object when the run is over:

```
seeker -p "does the build pass? run it" --json | jq '{ok, result}'
```

```json
{"type":"result","ok":true,"result":"…the answer…","error":null,"interrupted":false,
 "model":"qwen3.5:27b","provider":"ollama",
 "steps":[{"action":"Running npm run build","ok":true,"note":"exit 0"}],
 "warnings":[],"usage":{"input_tokens":7500,"output_tokens":96,"counted_by_provider":true},"duration_ms":4170}
```

`--output stream-json` prints one object per line as things happen (`start`, `step`, `text`, `warning`,
`error`) and the same result object last. With either, stdout carries nothing but JSON, and the exit code is
1 when the run failed or was interrupted. Nobody is there to approve anything in `-p`, so edits and commands
that would ask are not run and show up as steps with `"ok": false`; add `--yolo` to let them run.

## Reviewing a change

`/review` has SEEKER read a change and report what is wrong with it, most severe first, each with its file
and line and a case where it goes wrong. Nothing is changed: for that turn, edits and commands that change
something are refused whatever the approval mode is, also with `--yolo`.

| Command | Reviews |
| --- | --- |
| `/review` | everything changed since the last commit, staged or not, and new files |
| `/review staged` | what is staged |
| `/review commit <sha>` | one commit |
| `/review main` | what this branch adds on top of `main` (any branch or ref) |

Words after that say what to look at: `/review staged error handling`. It works from the phone too. A change
too large to hand over whole is given in part, and SEEKER reads the files for the rest. If you have a skill of
your own named `review`, `/review` runs that instead.

## Undoing changes

Before the first change of a message — a file written or edited, or a shell command that can destroy files —
SEEKER snapshots the folder. `/rollback` lists the snapshots, `/rollback 2` restores the second-newest,
`/rollback 2 src/app.js` one file from it, and `/rollback diff 2` shows what changed since. A rollback is
itself snapshotted first, so it can be undone.

Restoring the whole folder also takes the conversation back, to before the message that led to the change:
the model no longer remembers work that is no longer on disk. Undoing that rollback gives the conversation
back with the files. `/rollback 2 --files` restores the files and leaves the conversation as it is, and
restoring a single file never touches it. A checkpoint from an earlier session, or from before the
conversation was summarised, restores the files only and tells the model so.

Snapshots live in a separate git repository under `~/.seeker/checkpoints`; nothing is written into the
project's own `.git`. `node_modules`, build output, `.env` files and files over 10 MB are left out, and so
are not restored. Switch it off with `--no-checkpoints` or `/config checkpoints off`.

## Working on its own

- **`/goal <what to achieve>`** — SEEKER keeps going, message after message, until a judge (the same model, asked
  separately) finds the goal done. It stops after 20 turns, when it is blocked and needs you, or when you press
  Ctrl+C. `/goal pause`, `/goal resume`, `/goal clear`.
- **`/loop 5m <prompt>`** re-runs a prompt every five minutes; **`/loop <prompt>`** lets SEEKER pace itself (it
  looks less often while nothing changes). `--times N` and `--until <condition>` end it; so does the model saying
  the task is finished. `/loop stop`.
- **`/heartbeat every 10m <instruction>`** re-enters the session with that instruction whenever it is idle.
- **Scheduled jobs.** Ask in plain words ("every weekday at 9, summarise the open pull requests") and SEEKER
  creates a job with its `cronjob_manage` tool, after asking you. A job runs in a fresh session of its own: it may
  read and run harmless commands, changes files only if you allowed that for the job, and never runs a risky
  command. Replies are kept in `~/.seeker/cron/output` and shown in the open session (or pushed to your phone by
  `seeker remote`). Jobs run while SEEKER is open; to run them with nothing open, have the system scheduler call
  `seeker cron tick` every minute. `/cron` lists, pauses and removes them; so does the phone's **Schedule** tab.
  `/cron changes <id> on|off` (or tapping **Read-only** on the job's screen on the phone) switches whether a job
  may change files; turning it on is confirmed each time. A read-only run that had an action refused is reported as failed,
  with where to change that setting; a run that may change files and still answered is reported as done, with a
  note of how many actions were refused (and is delivered even if its reply was [SILENT]). Videos and other files
  a run's reply names show as cards under it on the phone's Schedule screen, and download like files in a chat.
- **Several helpers at once.** The `task` tool can hand out up to 20 jobs in one call, each to a helper agent
  with a context of its own. `/config maxHelpers <n>` says how many run side by side (1 to 20, default 20);
  the others wait their turn, and the reports come back in the order the jobs were given. Approval questions
  are put one at a time. Every helper fills a context of its own, so twenty cost about twenty times one:
  lower `maxHelpers` for a local model or a provider with tight rate limits. `/config subagentModel <model>` runs them on a
  cheaper model than the conversation.
- **Helpers that change files, kept apart.** Given `isolation: "worktree"`, a helper works in a git worktree of
  its own (`~/.seeker/worktrees/`) on a new branch `seeker/<job>-<id>`, made from the last commit. Helpers
  writing side by side cannot overwrite one another, and nothing reaches your folder on its own. A copy the
  helper left unchanged is removed with its branch; a changed one is kept, uncommitted, and the report says
  where it is and what changed. Merging it is for you to approve. Files git does not track (`node_modules`,
  `.env`) are not in the copy, and neither are your uncommitted changes. The folder must be a git repository
  with at least one commit.
- **A task board for bigger work.** SEEKER can split work into tasks on a board shared with its helpers, each
  task saying which others must be done first, and start workers (`task` with `workers: <n>`) that take ready
  tasks one by one until none are left. A worker gets the results of the tasks its task waited for, and can
  leave notes for the others. A task whose worker stopped without closing it is marked failed, and what waited
  for a failed task is shown as blocked rather than waited for forever. `/board` shows the tasks, who is on
  each and what came of them; the board lasts for the conversation and `/clear` empties it. Workers can also
  take `isolation: "worktree"`, but each then has its own copy: a task sees the *results* of the tasks before
  it, not their files.
- **A checklist that lasts across sessions.** Each project can have one checklist of deliverables in
  sections, with a percentage, for work that takes more than one conversation (a master tracker, not the plan
  of the task in hand). Ask SEEKER to make one from a plan, or start it yourself with `/checklist new <title>`
  and `/checklist add [<section> |] <item>`. SEEKER marks the item it begins and ticks it off when it is
  finished, and its tick must carry proof (the test that passed, the commit, the PR), which is shown next to
  the item. Your own tick (`/checklist done <id>`, `undo <id>`, `rm <id>`) needs none. The status row shows
  `☑ 4/17`. The list is plain markdown in `~/.seeker/checklists/`, outside the project, so it never ends up in
  a repository; `/checklist path` says where, and you may edit it by hand. Both engines use it: with Claude
  Code it comes in as `mcp__seeker__checklist`.
  On the phone, a session's **Checklist** tab shows the same list with its progress: tap a box to tick an
  item off (or open it again), tap the item for its proof and to start, reopen or remove it, and add items or
  start a checklist from there. It follows the file, so a tick made by SEEKER or in the terminal shows up.
- **`/swarm <goal>`: big work by a team, step by step.** SEEKER turns plan mode on, looks around and proposes
  the work as tasks for the board, how many workers, and whether they use worktrees; nothing is changed.
  `/swarm go` (or `/plan go`) approves it: the tasks go on the board, the workers do them, then one reviewer
  that may only look (`task` with `look_only: true`: edits and commands that change something are refused)
  checks the result against the goal, and SEEKER verifies what matters and reports what was done, what
  failed, what the reviewer found and what nobody checked. `/swarm off` cancels before it starts. Worktree
  branches are left for you to merge. On the phone, `/swarm`, `/swarm go` and `/board` are in the app's `/` menu.
- **`/orch <goal>`: the orchestrator.** Like `/swarm`, but code runs the plan, not the model. SEEKER turns
  plan mode on and proposes tasks, each with a **tier** (`easy`, `normal`, `hard`) that picks the worker's
  model, and a **check**: a command that exits 0 only when the task is done right. Before anything runs,
  `/orch go` (or `/plan go`) lists every task and its check. Each task then goes to a worker on the model of its
  tier, and the check runs after it, with the usual approval for commands. When a check fails, the next try is
  told the error. After two failed tries, the task moves one tier up. After `orchAttempts` tries it fails, and
  the tasks waiting for it never start. The lead reports in a turn where it may only look, so the orchestrator
  itself never changes a file. With Claude Code or Anthropic, the tiers default to Haiku, Sonnet and Opus.
  Set your own with `orchTiers`. `/orch off` cancels before it starts.
  **Across projects:** list other folders in `orchProjects` (`/config orchProjects ~/api, ~/web`). The lead is
  told about them, and each task names its project. A task's worker runs in that folder with that project's
  instructions and memory, and its check runs there too. A change the worker would make to a file outside that
  folder is refused without asking, even with full access, and so is one through a link that leads out.
  Shell commands are not confined this way; turn on `sandbox` for that. A plan that names a project not on the
  list is sent back to the lead.
  **On the phone:** the session shows the orchestrator as a card. While it is planned, the card lists the tasks
  of the proposed plan by project, with their tier and check, and has **Approve & run** and **Cancel**. While
  it runs, the card shows progress, cost against `swarmBudget`, and every task with its model and whether its
  check passed. A running worker has a **Stop** button. Tap a task to see each attempt and its check output.
  When the run is over, a failed task has **Retry**, and **Answer**, which retries it with your note
  (`/orch retry <task> [note]`). Tasks that are done stay done, and the ones that waited for it follow. A push
  tells you when a task fails for good and when a project's tasks are all done. `/orch` and `/orch go` are in
  the app's `/` menu.
- **Watching the helpers.** While helpers work, a panel above the input box lists each one: what it is on
  (a worker's task on the board), what it has spent and for how long, and how it ended. On the phone the
  same list is a card in the session's timeline, with a **Stop** button per running helper: it stops that
  one only, its task on the board is failed with the reason, and SEEKER and the other helpers go on.
  `swarmBudget` (under "Keeping the cost of a long session down") limits what they may spend together.

- **Agents of your own.** A helper can be given a role, and optionally a model and a set of tools, in a file:
  `~/.seeker/agents/<name>.md` (yours, in every project) or `.seeker/agents/<name>.md` (this project's; one of
  the same name replaces yours).

  ```
  ---
  name: reviewer
  description: Reads a change and reports bugs, most severe first
  model: claude-haiku-5-5        # optional: a model on the provider in use, or provider:model
  tools: read_file, grep, glob   # optional: the only tools it gets
  ---
  You review code. Report what is wrong, with file and line. Do not fix anything.
  ```

  SEEKER is told which agents exist and hands work to one through its `task` tool ("have the reviewer look at
  this change"). The agent starts with an empty context, its role as instructions, and only the tools listed.
  Without `model` it runs where helpers run (`subagentModel`). A project's file may pick a model but not
  another provider; a file that reads like a prompt injection is not loaded. `/agents` lists them.

These three (`/goal`, `/loop`, `/heartbeat`) live with the session: they end when you quit.

## As a backend for other apps

`seeker serve` offers SEEKER as an OpenAI-compatible API (`/v1/chat/completions`, streaming or not, and
`/v1/models`), so a chat frontend such as Open WebUI or a script using the `openai` package can use it, with
SEEKER's tools doing the work in the folder it was started in:

```
SEEKER_API_KEY=$(openssl rand -hex 24) seeker serve          # http://127.0.0.1:8642/v1
```

It listens on this machine only and every request needs the key. Nobody is there to approve anything, so a
request can read files and run harmless commands but not change anything; `"apiServer": { "allowChanges": true }`
in the config lets requests edit files and run ordinary commands. Risky commands are refused either way.

## In a chat app

`seeker gateway` answers in Telegram, Discord or Slack. Each chat is its own conversation, working in the folder
the gateway was started in. Nothing has to be reachable from the internet: SEEKER connects out to the chat service.

```json
"gateway": {
  "telegram": { "token": "123456:ABC…", "allow": ["123456789"] },
  "discord":  { "token": "…", "allow": ["223344556677889900"] },
  "slack":    { "botToken": "xoxb-…", "appToken": "xapp-…", "allow": ["U012ABCDEF"] }
}
```

Set up only the ones you use; the tokens can also come from `TELEGRAM_BOT_TOKEN`, `DISCORD_BOT_TOKEN`,
`SLACK_BOT_TOKEN` and `SLACK_APP_TOKEN`.

- **Telegram:** make a bot with @BotFather, then in SEEKER type `/config telegramToken` and paste its token (hidden), and
  `/config telegramAllow <your user id>`; both are in the `/config` menu too. They are changed only in the terminal, not from
  the phone. Restart a gateway that is already running.
- **Discord:** make an application with a bot, invite it to your server, and use the bot token. No privileged intent
  is needed.
- **Slack:** make an app with Socket Mode on, an app-level token (`connections:write`), the bot scopes `chat:write`,
  `im:history` and `app_mentions:read`, and the events `message.im` and `app_mention`.

Nobody is let in by default. Only the user ids in `allow` get an answer; anyone else is told their own id once, so
to find yours, message the bot and copy the id it replies with. In a group or channel the bot answers only when it is
mentioned. Before SEEKER edits a file or runs a command it asks in the chat (`y`, `n`, or say what to do instead),
and "run without asking" is never available from a chat. `/new` starts a fresh conversation, `/stop` interrupts,
`/status` shows the model and folder.

## In an editor

`seeker acp` runs SEEKER as an agent inside an editor that speaks the
[Agent Client Protocol](https://agentclientprotocol.com), such as Zed. The editor starts the process itself and
shows the answer, the tool steps and the permission questions in its own panel. In Zed's settings:

```json
"agent_servers": { "SEEKER": { "type": "custom", "command": "seeker", "args": ["acp"] } }
```

It uses the provider, model and permission setting from `~/.seeker/config.json`. Sessions are not reloaded by the
editor yet, and MCP servers passed by the editor are ignored (SEEKER's own `/mcp` servers are not started either).

## Hooks

Commands of your own that run at fixed points and can veto or adjust what happens. In `~/.seeker/config.json`:

```json
{ "hooks": { "pre_tool_call": [{ "matcher": "bash|write_file", "command": "~/bin/guard.sh", "timeout": 60 }] } }
```

Events: `pre_tool_call`, `post_tool_call`, `pre_llm_call`, `post_llm_call`, `on_session_start`, `on_session_end`,
and six that only tell a hook what happened: `on_approval_request` (SEEKER is waiting for your answer — a place
for a sound or a notification), `pre_compact` and `post_compact` (the conversation is summarised),
`subagent_start` and `subagent_stop` (a helper, with its report), and `on_error` (a turn failed).
A hook gets one line of JSON on stdin (`hook_event_name`, `tool_name`, `tool_input`, `cwd`, …). A `pre_tool_call`
hook may print `{"action":"block","message":"…"}` (or exit with code 2) to stop the call, or
`{"action":"modify","args":{…}}` to change its arguments; a `pre_llm_call` hook may block the message or print
`{"context":"…"}` to add to it. A hook that fails does not stop the work unless it has `"fail_closed": true`.
No hook runs until you have approved that exact command in `/hooks`.

## Mods

Hooks change what SEEKER does from outside; a mod changes SEEKER itself. It is a folder of your own in
`~/.seeker/mods/` whose `mod.mjs` (JavaScript, with any files of its own beside it) can add:

- **a slash command**, listed with the others as you type `/`;
- **a segment in the row under the status bar** (the git branch, a deploy's state, a price);
- **a panel**: a few rows above the input box that stay there and update;
- **a toast**: a short line in the conversation;
- **handlers on the same events as hooks**, run inside SEEKER: a `pre_tool_call` handler can stop a call or change
  its arguments, a `pre_llm_call` handler can hold a message back or add to it.

```js
// ~/.seeker/mods/guard/mod.mjs
export default function (seeker) {
  seeker.command('hello', 'Say hello', (arg) => seeker.toast(`Hello ${arg || 'there'}`)); // return text to send it as a message
  seeker.status(() => seeker.colors.accent(`● ${seeker.model}`));
  let ticks = 0;
  seeker.every(5000, () => ticks++); // redraws after each tick
  seeker.panel(() => [`  guard · ${ticks} ticks`]);
  seeker.on('pre_tool_call', ({ tool, args }) => {
    if (tool === 'bash' && /git\s+push\b.*--force/.test(args.command ?? '')) return { block: 'No force pushes.' };
  });
}
```

`/mods new <name>` writes one to start from. A mod runs with your full user rights, so none runs until you approve
it in `/mods`, and the approval is for every file in its folder as they were then, `node_modules` included: if
any of them changes, it stops until you approve it again. A symlink in a mod's folder (or a symlinked folder) is
refused, since what it points to could change without the folder changing. `/mods` also turns one off or reloads it; `/mods reload` reloads them all. A mod cannot
take one of SEEKER's own command names, a mod that throws is skipped with a warning, and its command runs from the
phone only if it was added with `{ phone: true }`. Mods run in the interactive terminal, not in `-p` or
`seeker remote`. What a status segment or panel returns is drawn on every redraw, so work it out in `every` and
return what it found.

## Editing video

The bundled `video-editing` skill (`/video-editing`, or just ask: "cut this to the first 20 seconds and make it
9:16") edits video files you already have. It comes with a Python script on top of ffmpeg, one command per
edit: trim, join clips, reframe for vertical or square, change speed, cut out silences, burn in captions or a
title, level or replace the sound, add music under speech, make a GIF, compress to a size. Each edit writes a
new file and never the one it was given, and reports the result's length, size and resolution so SEEKER can
check it; it then looks at frames of the result before telling you it is done.

It needs `ffmpeg` and `python3`; captions and titles also need Pillow (`pip install pillow`). Drag the file
into the terminal to name it. For planning a video from a brief, there is the `video-production` skill.

### Editing like a pro, and matching a reference

The bundled `video-editor` skill (`/video-editor`, or "edit this like that video") works as an expert editor for
film, YouTube Shorts, Instagram Reels and TikTok: hook and pacing, cut craft, colour, loudness, captions placed
outside each app's UI, and an export per platform. Give it a reference video and it measures the edit with a
bundled script (`scripts/refcut.py`, Python and ffmpeg only): every cut and shot length, how much each shot moves,
the colour look, loudness, the music's tempo and how many cuts land on a beat. It then plans the same rhythm with
your footage, writes a `.cube` LUT that moves your colour towards the reference's look, renders frame-exact, and
compares the result with the reference until the gaps are closed. Text, zooms and speed ramps are read from stills
of each shot. It rebuilds the structure and style with your own footage, music and words; it does not reuse the
reference's media.

## Analysing the crypto market

The bundled `crypto-market-analysis` skill (`/crypto-market-analysis SOL`, or just ask: "how does ETH look this
week?") reads a coin, or the market as a whole, on three layers. Technical: trend, momentum, volatility and
support/resistance on two timeframes, plus perp funding, open interest and long/short. Fundamental: supply and
dilution, valuation, TVL, fees and revenue for protocol tokens, unlocks and recent news. Macro: the dollar, the
10-year yield, US stocks, VIX and gold, how closely the coin has moved with each, and the dates of the next Fed
and inflation releases. It ends with bull, base and bear scenarios, each with a trigger level and the level that
would prove it wrong.

The numbers come from a script in the skill (`scripts/market.mjs`, Node only, no API keys) that pulls free public
data (Binance with OKX as fallback, CoinGecko, DefiLlama, alternative.me, Yahoo Finance) and computes the
indicators from closed candles only. A source that fails is reported as a gap, never estimated. It is analysis,
not financial advice, and it never touches an exchange account.

## Security testing your own projects

Two bundled skills, one for code and one for a running app. `security-audit` reviews source you own — authz,
injection, secrets, SSRF, unsafe deserialization, dependencies — with an exploit path and a fix for each
finding. `pentest` is the live companion (`/pentest`, or "pentest my staging"): it drives a *running* instance
you own and tests auth, authz/IDOR, injection, SSRF and business logic by hand, and reproduces each finding
against the target. It only tests what you own or are authorised to assess, prefers staging over production,
and stays non-destructive unless you approve a specific action.

Its recon starts from a bundled script (`scripts/probe.mjs`, Node only, no keys) that sends only GET / HEAD /
OPTIONS and reports real response data: TLS and HSTS, missing or weak security headers, stack-leaking headers,
cookie flags, CORS reflection with credentials, allowed methods, and sensitive paths — classified by
content-type, so an SPA's `200 text/html` for a missing file isn't mistaken for an exposed one. The hard bugs
(auth, IDOR, logic) are then tested by hand against your target.

For a whole-product check, `seeker-bug-hunter` (`/seeker-bug-hunter`, or "audit production") audits a live site you
own together with its code. It splits the audit into 40 work packages, run by subagents in waves where the engine
allows it, walks real user journeys in a browser, and has critical and high findings verified a second time. The
report ranks findings from Critical to Low and comes with a coverage matrix, a backlog and a remediation timeline.
It only audits: it does not change code, deploy, pay or send anything. A full run uses a lot of tokens.

### Before installing someone else's code

`repo-scan` (`/repo-scan`, or "is this repo safe to install?") checks an open-source repo or package
*before* it runs on your machine, without running any of it. It fetches the GitHub repo, or the exact npm/PyPI
tarball you would install, into a temp folder, and its bundled scanner (`scripts/scan.mjs`, Node only, no
keys) reports what executes on install or on open (npm lifecycle scripts, `setup.py`, build backends,
`.vscode` folder-open tasks, devcontainer commands, MCP configs, `.pth` files), malware patterns (reverse
shells, decode-and-eval, download-and-run, miners, credential and wallet reads, webhook and paste-site
exfiltration, persistence), obfuscation, hidden Unicode (Trojan Source), shipped binaries, typosquatted
dependencies, and known advisories from OSV, including packages reported as malware. Each finding comes with
`file:line`; the agent then reads every install hook and critical finding by hand and gives a verdict. Text in
the repo is treated as data, so instructions planted for AI agents are reported, not followed. A clean result
means no known red flags, not proof of safety.

### Rebuilding an app

`reverse-engineer` (`/reverse-engineer`, or "rebuild this app") first settles whose app it is. For an app you
own or are authorised to rebuild (lost source, a legacy system, a migration) it works from evidence: its
bundled `scripts/surface.mjs` (Node only, reads files, never runs or fetches them) maps a built frontend's
routes, API calls, GraphQL operations, env variables, storage keys, sockets and third-party services, flags
key-shaped strings masked, and with `--recover` writes the original sources embedded in source maps to a
folder of your choice. A HAR from your own session and a schema dump complete the API and data model, and
parity is checked by replaying read-only requests and comparing screens. For someone else's product it works
clean-room: it studies the product as a user, writes a functional spec in its own words, and builds a rival
with your own code, design, name and copy, without touching their bundle or private API.

## Reading and checking files

`read_file` also reads PDFs (needs `pdftotext`), Word and OpenDocument files, `.xlsx`, notebooks and SQLite
databases as text. After `write_file` or `edit_file`, JavaScript, JSON, Python, shell, Ruby and PHP files are
checked for syntax, and a file that does not parse is reported with the result.

## Backup models and several API keys

In `~/.seeker/config.json`:

```json
{
  "fallback": [
    { "provider": "openrouter", "model": "anthropic/claude-sonnet-5.5" },
    { "provider": "ollama", "model": "qwen3.5:27b" }
  ],
  "providers": { "openai": { "apiKeys": ["sk-…", "sk-…"], "keyStrategy": "fill_first" } }
}
```

When the chosen model is rate limited, out of credit, rejects the key or is down, SEEKER first moves to the
provider's next API key, then waits and retries, then moves down the `fallback` list, and says so. Your own
model is tried again on a later message. A request that is simply wrong (too long, malformed) is not sent
elsewhere. `keyStrategy` is `fill_first` (default), `round_robin`, `least_used` or `random`; `/status` shows
the chain.

## Remote control from a phone

![The phone app: Home with the Live Agent card and each project's character, the list of sessions, and a session waiting for approval](docs/remote.png)

`seeker remote` runs the agent on your computer and connects it to a relay (`remote-server/`, a
dependency-free Node server you deploy yourself, for example on Railway). The phone opens the web app
served by that relay.

Every user runs their own relay. A relay knows one access token and serves one computer; there is no
shared or public relay, and no account to sign up for. It is a single Node file with no dependencies and
no database, so the smallest plan of any host is enough.

### Set it up

**1. Create your secret.** On the computer where SEEKER is installed:

```
seeker remote --setup
```

It prints one line to copy:

```
SEEKER_REMOTE_AUTH=<64 hex characters>
```

This is a hash of your access token. It lets the relay recognise your devices and is safe to hand to a
host; it cannot be used to read or send anything. The secret itself stays in `~/.seeker/config.json`.

**2. Deploy the relay.** Deploy the folder `remote-server/` (not the whole repository) with that variable set.

On [Railway](https://railway.com), with its CLI installed and `railway login` done:

```
cd remote-server
railway init                                   # create a new project
railway up                                     # first deploy; creates the service
railway variable set "SEEKER_REMOTE_AUTH=<the value from step 1>"  # redeploys with it
railway domain                                 # gives the service a public https address
```

On any other host (Render, Fly.io, a VPS, …) the relay needs:

| | |
| --- | --- |
| Start command | `node server.mjs`, in `remote-server/` |
| Node | 20 or newer |
| `SEEKER_REMOTE_AUTH` | the value from step 1 |
| `PORT` | the port to listen on; most hosts set it for you (default 8787) |
| Address | public and **https** — the phone app and its notifications do not work over plain http |
| Health check | `GET /healthz` answers `{"ok":true}` |
| Proxy | must not buffer responses (the relay streams events) or cut idle connections short |
| `SEEKER_TRUST_PROXY=1` | only behind a proxy that sets `x-forwarded-for` itself; Railway is detected automatically |

Check it: `https://<your-relay>/healthz` shows `{"ok":true}`, and `https://<your-relay>/` shows the SEEKER sign-in page.

**3. Tell SEEKER where the relay is.**

```
seeker remote --url https://<your-relay>
```

**4. Pair your phone.**

```
seeker remote --setup
```

This time it prints a link that ends in `#k=…`. Open it on your phone (on macOS it is also copied to the
clipboard). The link holds your secret: anyone who has it can see your sessions and approve commands on
your computer, so do not post it, screenshot it, or send it over a channel you do not trust.

On iPhone, use Share → **Add to Home Screen** and open SEEKER from there; on Android, the browser menu →
**Install app** (or Add to Home screen).
Then turn on notifications in the app's Settings tab.

**5. Start it.**

```
seeker remote                          # the current folder
seeker remote ~/project-a ~/project-b  # several projects, one workspace each
```

Leave it running; the phone shows the computer as online. The computer has to stay on, and on macOS it is
kept awake while `seeker remote` runs. Stop it with Ctrl+C.

### What the phone shows

- **Opening the app** — the robot assembles from pixels and wakes (about 1.4 s) over Home, which is already
  loading beneath it; a tap skips it, and with Reduce Motion on it is not shown. It plays when the app is
  started, not when you come back to an app left open, and a notification still opens its own screen.
- **Home → Control Center** — the live agent: the robot shows what the agent in front is doing, from what the
  computer reports (idle, thinking, coding, executing, awaiting approval, completed, failed, or disconnected
  when the phone cannot reach the computer), with Open session and Switch agent. Then what the agent is doing now (or, when nothing runs, how the latest task ended),
  the connected computer with its state and the measured round trip, the last 24 hours (projects that were
  active and tool runs, counted from the conversations themselves), the tokens used today — tap it for the
  last seven days and the total since counting began — and
  `/init` `/model` `/resume`.
- **Home → Projects** — the open projects in one list, with search (name, folder, branch), sorting and a
  filter for terminal sessions. Under **On your Mac**, the project folders found in your home folder open
  with one tap. The **+** opens a folder by its path, or makes a new one for a new project. A new folder can
  only be made inside your home folder, and never in a hidden one.
- **Quick switcher** — the two-arrow button at the top right of Home, Sessions and Settings opens a sheet with
  every session, the ones that need you first, what each is doing, and how many are running (the number on
  the button). Tap one to go there; nothing else is stopped by switching. *Queued instructions* lists what
  waits in every session, to remove or resume. What you were typing stays with the session you typed it in.
- **Sessions** — every open project as one compact row: its name, the latest instruction, a small status pill
  (Executing, Approval needed, Queued, Failed, Stopped, Completed, Idle), the model, tool runs and when it was
  last active. Search by project, instruction or model; filter by status (the counts are live); sort by
  activity, name or status. The session you opened last is marked in amber.
- **A session** — what the agent is doing right now (thinking, running a tool, writing, waiting for you,
  finished, failed or stopped), every step as it happens with its output, and context, tokens and tool
  counts as the computer reports them. Stop, Review, Resume and Retry appear only when they apply. The title
  and the Activity / Tools / Metrics tabs stay in place while the conversation scrolls, and each tab keeps
  the place you were reading.
- **Copying from a reply** — every block in a reply (a caption, a prompt, a command) has its own **Copy**
  at its top right: it copies that block exactly as written and says Copied for a moment.
- **Schedule** — a tab of its own with the Mac's scheduled jobs: when each runs next and, on a line of its own,
  how its last run went. A run that answered but had actions refused says so in amber (*Done, 2 refused*). A job's
  page opens with its latest result: a summary, the files it left and **Reply**, which sends your answer with that report
  to the conversation of the job's folder, where approvals reach the phone. Below are **Run now**,
  **Pause**/**Resume**, the earlier runs, the settings and prompt (folded), **Edit** and **Remove**. In a full
  reply, what it said while working is folded under the report. **New** and **Edit** share one form: the days and
  a time, an interval, one date, or typed like `every 2h` / `0 9 * * *`, with the first run shown before you save;
  what you typed is kept if the form closes. A job that may change files is asked about once more on the phone
  before it is made or its prompt is changed. Only the jobs' own saved replies can be read this way.
- **Sending while it works** — a message sent while the agent is busy asks where it should go. *Queue next*
  keeps it on the computer (`~/.seeker/queue.json`) and runs it when the current task has completed, in the
  order sent. *Steer current task* hands it to the running task, which reads it before its next step; with
  Claude Code it goes into the running request, and Claude Code takes it in between its tool rounds. After a task that was stopped or failed, and after `seeker remote` is restarted,
  nothing waiting starts by itself: the queue is paused until you resume it. Pictures cannot be queued, and
  a session typed in a terminal has no queue.
- **Approvals** — each command and each file change waits here. A change is shown as a diff with line
  numbers; a command the safety patterns flag is marked dangerous. One request is one command or one file.
- **A model and a character per project** — `/model` inside a project switches that project only, and the
  computer keeps the choice for it (`projectModels` in `~/.seeker/config.json`), so it comes back on that
  model when opened again; *Use the default model* lets it follow Settings again. Each project can also have
  its own character on the Live Agent card (session menu → Character), kept on the phone.
- **Settings** — connection, the default model (used by every project without one of its own), and which notifications this phone gets: finished tasks, approvals
  and questions, errors. Everything `/config` holds is here too: thinking, whether to ask for approval,
  context window, steps per message, how long a model stays in memory, the Ollama address, and the two
  terminal display settings. A cloud provider's API key can be entered here; it is stored on the computer
  and never sent back. A setting takes effect at once for projects opened from the phone; a `seeker`
  already running in a terminal keeps what it started with.

Nothing on these screens is estimated on the phone. A number the computer has not reported shows as “—”.

### A session you are typing in the terminal

While `seeker remote` is running, a plain `seeker` started in a terminal on the same computer joins it by
itself and shows on the phone as a *terminal session*. Nothing has to be set up; if `seeker remote` is not
running, the terminal works exactly as before.

- **A picture from the phone** — send a screenshot with no text and its path is put into the message you are
  typing in the terminal, as if you had dragged the file in. Finish the sentence and press Enter.
- **A message from the phone** — one with words runs as a turn of its own when the terminal is free. What
  you had half typed is back in the box afterwards. `!` shell lines are not run from the phone.
- **Commands and skills from the phone** — `/status`, `/compact`, `/skills`, `/memory`, `/cron`, `/goal`,
  `/loop`, `/help` and any `/<skill>` run as they would typed in the terminal (in a project opened from the
  phone too). Settings (`/yolo`, `/think`, `/config`) change only projects opened from the phone, and are saved
  like the Settings tab; a terminal session's own settings are changed in that terminal. What needs a picker or
  must not come from a lost phone stays in the terminal: `/hooks`, `/mods`, `/mcp`, `/rollback`, `/key`, `/paste`,
  `/exit`; and in a terminal session, `/resume`.
- **Continuing a saved conversation** — in a project opened from the phone, `/resume` (also in the `/` menu and
  on the home screen) lists that folder's saved conversations, newest first; tap one to continue it, with its
  transcript back on the phone. After a restart (`/restart`, or `seeker remote` started again) each project
  carries on with the conversation it had, instead of opening empty.
- **Approvals** — asked in both places; the first answer decides and the other one closes.
- **Moving a conversation from the phone to the terminal** — `cd` into the project and run `seeker -c` (or
  `/resume` and pick it). The phone's copy closes, its transcript moves to the terminal session, and a phone
  that had it open follows it there, so there is one conversation and nothing overwrites anything. If the
  phone is still working on it (or has instructions queued), it keeps its copy and the terminal goes on in a
  separate one; run `seeker -c` again once the phone has finished.
- **Not from the phone** — a new conversation, another model, and closing the session are done in the
  terminal. A session started with `--yolo` takes tasks from the phone only when that phone has its app lock on
  (Settings → App lock), since they run without asking. The phone says whether its lock is on; that is a
  reminder for the app, not a check the Mac can verify: what keeps others out is the pairing secret.

### Later

- **New phone:** run `seeker remote --setup` again and open the link on it.
- **Restarting it (after an update):** send `/restart` from a project in the app. The new code is checked
  first (if it does not load, the running one is kept and the app says why), a new `seeker remote` starts on
  its own, and the old one stops once it has; the app reconnects by itself. It waits while another project is
  still working. Do not ask the agent to restart it with a command: the agent runs inside `seeker remote`, so
  it would end itself and the command with it. Such a command is refused, whatever the approval mode.
- **If it stops by itself:** its log is in `~/.seeker/remote.log` (dated lines, keys hidden; at 2 MB the
  file moves to `remote.log.1`). An error nothing caught is written there with its stack, and a new
  `seeker remote` starts in its place the way `/restart` starts one; after 3 crashes in 10 minutes it stays
  down and the log says so. A relay that has locked your address out after wrong attempts (a phone on the
  same Wi-Fi with an old link, say) is waited out instead of ending it.
- **Lost phone, or the link leaked:** delete `"secret"` under `"remote"` in `~/.seeker/config.json`, run
  `seeker remote --setup`, put the new `SEEKER_REMOTE_AUTH` on the relay, and pair your phones again. The old
  link stops working as soon as the relay has the new value.
- **Updating the relay:** pull the repository and deploy `remote-server/` again (`railway up`). Nothing is
  stored on it, so nothing is lost.
- **Trying it locally first:** `SEEKER_REMOTE_AUTH=<value> node remote-server/server.mjs`, then
  `seeker remote --url http://localhost:8787`. Plain http is accepted for `localhost` only.

### How it is protected

- The computer only makes outbound connections; no port is opened.
- Conversation and commands are encrypted between phone and computer (AES-256-GCM). The relay holds only
  a hash of the access token (`SEEKER_REMOTE_AUTH`) and can neither read nor forge anything.
- Edits and commands need approval on the phone unless you switch that off (in `/config`, or in the phone's
  Settings). Even then, risky commands and files outside the project folder are still asked about.
- The relay stores nothing on disk; after a restart the computer sends its state again.
- Wrong tokens are locked out per address. On Railway the caller's address is read from `x-forwarded-for`;
  behind another proxy that sets that header itself, set `SEEKER_TRUST_PROXY=1`. Without a proxy leave it unset.
- Push notifications (approval needed, question from the model, task finished) go straight from the
  computer to the phone's push service with Web Push encryption (`src/webpush.mjs`); the relay is not
  involved. Turn them on in the app's Settings. On iPhone the app must first be added with
  Share → Add to Home Screen.
- The number on the app's icon counts what waits for you: requests waiting for an answer, and tasks whose
  end you were notified of and have not opened since. The computer counts it and sends it with each push;
  while the app is open it follows the computer's state. It needs notifications on, and on iPhone the app on
  the Home Screen (iOS 16.4 or later). Where the icon cannot show a number, the same counts sit on
  Approvals and Sessions in the dock. Unpairing clears it and stops this phone's notifications.
- App lock (Settings → App lock): Face ID, with a 6-digit PIN as the backup, asked for when the app opens
  or has gone unused for 1, 5, 15 or 60 minutes. It lives on the phone only: the PIN is kept as a salted
  PBKDF2 hash, Face ID is a passkey for this site that must report the user as verified. Three wrong PINs
  within 10 minutes unpair the phone (its pairing, lock and kept files are removed, and the Mac sends a
  notification); pairing again with `seeker remote --setup` is the way back. A forgotten PIN means pairing
  again too. The lock
  hides the screens; it does not encrypt what the app keeps on the phone, and push notifications still show
  their text on the lock screen.

Developed on macOS. The pairing-link copy and the keep-awake helper are macOS-only; everything else is
plain Node.

## How it works

| File | What it does |
| --- | --- |
| `src/cli.mjs` | arguments, startup, interactive loop |
| `src/agent.mjs` | the agent loop: model → tool → result → model, plus context compaction |
| `src/tools.mjs` | `read_file` `write_file` `edit_file` `bash` (also in the background) `process_output` `process_stop` `glob` `grep` `list_dir` `web_fetch` `web_search` `ask_user` `task` `skill` `memory` `session_search` `skill_manage` `cronjob_manage` `todo_write` `checklist` |
| `src/permissions.mjs` | what runs freely and what asks first |
| `src/prompt.mjs` | system prompt, project instructions, memory and skill sections |
| `src/providers.mjs` | provider list and adapters: Ollama, OpenAI-compatible, Anthropic (SDK) |
| `src/claude-code.mjs`, `src/external-tools.mjs` | the Claude Code provider through the Claude Agent SDK; display and permission class of its tools |
| `src/ollama.mjs`, `src/http.mjs` | Ollama streaming client and basic HTTP |
| `src/mcp.mjs` | MCP servers: extra tools named `mcp__<server>__<tool>` |
| `src/skills.mjs` | skill discovery and loading |
| `src/checklist.mjs` | the project checklist: its markdown file in `~/.seeker/checklists/`, the `checklist` tool, `/checklist` and the phone's Checklist tab |
| `src/memory.mjs`, `src/review.mjs` | the stores SEEKER writes itself, the scan that keeps instructions and secrets out, the look back after a reply |
| `src/skill-manage.mjs` | skills SEEKER writes and patches, how often each is used, the curator |
| `src/session-search.mjs` | searching and reading earlier conversations |
| `src/context-files.mjs`, `src/references.mjs` | project instruction files and `@` references |
| `src/checkpoints.mjs` | snapshots before a change, `/rollback` |
| `src/failover.mjs` | API key rotation, retries and backup providers |
| `src/autonomy.mjs` | `/goal`, `/loop` and `/heartbeat` |
| `src/cron.mjs`, `src/cron-runner.mjs` | scheduled jobs: schedules, the job store, running a due job |
| `src/hooks.mjs` | the user's shell hooks and their approval |
| `src/mods.mjs` | the user's mods: loading, approval, their commands, status row, panels and handlers |
| `src/gateway.mjs`, `src/platforms/` | `seeker gateway`: Telegram, Discord and Slack |
| `src/acp.mjs` | `seeker acp`: the Agent Client Protocol for editors |
| `src/api-server.mjs` | `seeker serve`: the OpenAI-compatible API |
| `src/lint.mjs`, `src/extract.mjs` | syntax check after a write; documents read as text |
| `src/remote.mjs`, `src/webpush.mjs`, `remote-server/` | remote control: daemon on the computer, push notifications, relay and phone web app |
| `src/session.mjs`, `src/config.mjs` | saved conversations (`~/.seeker/sessions/`) and settings (`~/.seeker/config.json`) |
| `src/commands.mjs`, `src/menu.mjs` | slash commands, the `/config` menu, the `/model` and `/resume` pickers |
| `src/ui.mjs`, `src/markdown.mjs`, `src/text.mjs` | rendering: header, panels, tool-step tree, status bar; measuring and wrapping coloured text |
| `src/highlight.mjs` | code in colour (keywords, strings, calls, numbers, types, comments) in diffs and code blocks, by the file's language or the block's tag |
| `src/theme.mjs` | the one palette for the terminal and the phone app (amber brand, blue tool at work, purple thinking, green done, red failed); written as 24-bit, 256 or 16 colours depending on the terminal, none with `NO_COLOR` |
| `src/images.mjs` | images in a conversation: finding the files a message names, loading them, the clipboard, previews and whole pictures for the phone, the Quick Look picture on a file card |
| `src/desktop.mjs` | seeing and using the Mac's screen: `screen_look` and `screen_act`, the pictures, the controls of the front window, the mouse and keyboard, and the check for actions that send, delete or pay |
| `src/dive.mjs` | `/dive`: its modes (dry-run, guide, drive), the note the model gets, and the limit the permission check holds |
| `src/dive-voice.mjs` | `/dive voice`: replies read aloud (`say` or Azure), the Mac's microphone recorded until you pause, "stop" heard |
| `src/dive-overlay.mjs` | A dive's hotkey (heard in any app: stops the step, brings SEEKER back) and the strip at the top of the screen |
| `src/dive/telemetry.mjs` | A dive's stage timings (monotonic), P50/P95, and the text-only record saved per dive |
| `src/dive/engine.mjs` | `diveEngine`: legacy, native or auto, chosen once per dive; never switched mid-dive |
| `src/dive/native-client.mjs` | The local socket to the Seeker Dive app (protocol/dive-ipc-v1.md): token handshake, requests, events |
| `src/dive/native-desktop.mjs` | The native engine: the same Desktop checks over the app's frames, AX cache, input and waits |
| `src/dive/native-bridge.mjs` | The app as the dive's face: status, approval cards, Stop/Pause/takeover, steering, on-device speech |
| `src/dive/host.mjs` | `seeker dive-host`: a dive with no terminal, started from the app's menu bar |
| `src/dive/models.mjs` | `seeker dive-models`: the models the app's Model menu offers, and its `--model` pick |
| `src/dive/session.mjs` · `router.mjs` · `capabilities.mjs` | Task states and intent revisions · where an instruction goes · what each provider can really do |
| `src/dive/recipes.mjs` · `memory.mjs` · `audit.mjs` · `apps.mjs` | Reviewed recipes · saved preferences · past dives and the diveModel breaker · app shortcuts |
| `native/SeekerDive/` | The Seeker Dive companion app (Swift): ScreenCaptureKit, AX, CGEvent, on-device speech, panel, inspector |
| `src/speech.mjs` | cloud voices for talk mode: a piece of a reply spoken by Azure AI Speech with the key kept on the Mac |
| `src/transfer.mjs` | whole files between the phone and the Mac: encrypted pieces through the relay, the inbox, the files an answer offers for download and what their cards show (a video's length, when it changed) |
| `src/mascot.mjs` | the robot and the wordmark in the header, and the robot and person by each message, drawn as pixels, with their animation |
| `src/screen.mjs`, `src/input.mjs` | full-screen layout on the alternate screen (header pinned on top, input box at the bottom, the conversation scrolled inside SEEKER) and the input editor |

What changed from version to version is in [CHANGELOG.md](CHANGELOG.md).

## Tests

```
npm test
```

The tests run offline and in a scratch home folder of their own. When trying things by hand, use
`SEEKER_HOME=/tmp/some-folder seeker` so your real configuration and history are left alone.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security problems are reported privately, see [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE)
