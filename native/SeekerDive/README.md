# Seeker Dive (macOS companion)

The native companion for SEEKER's Dive: a menu bar app that captures the screen (ScreenCaptureKit), reads controls
(Accessibility), posts input (CGEvent), listens (AVAudioEngine + Speech) and shows the Graphite Amber command center,
overlay, approval card and inspector. SEEKER (Node) connects to it over the local socket described in
[`protocol/dive-ipc-v1.md`](../../protocol/dive-ipc-v1.md).

Requires macOS 13 or later and Xcode (Swift 5.9+).

## Build

```sh
swift build            # debug build
swift test             # unit tests for SeekerDiveCore (envelopes, gates, key map, change detection)
./build.sh             # release build → native/build/Seeker Dive.app, signed ad hoc
./build.sh --install   # …and copy it to ~/Applications
```

## Run

```sh
open "../build/Seeker Dive.app"                                       # normal start (menu bar robot)
"../build/Seeker Dive.app/Contents/MacOS/SeekerDive" --selftest      # one JSON line: version, capabilities, permissions, displays
"../build/Seeker Dive.app/Contents/MacOS/SeekerDive" --fixture       # also opens the "Dive Fixture" test window
```

At start it writes a fresh token to `~/.seeker/dive/native.token` and listens on `~/.seeker/dive/native.sock`.
Development aids: `SEEKER_DIVE_DEBUG=1` logs to stderr; `SEEKER_DIVE_VISIBLE_IN_CAPTURE=1` lets the companion's own
panels appear in screenshots; `SEEKER_DIVE_OPEN=inspector,performance,settings,onboarding,popover,panel` opens those
at launch.

## Permissions

- **Screen Recording** — capture during a session.
- **Accessibility** — reading controls and posting input (also used by the takeover event tap).
- **Microphone** and **Speech Recognition** — optional, asked for only when listening is first turned on.

macOS grants these to the app that asks. Started with `open`, that is Seeker Dive itself; started by running the
binary from a terminal, macOS attributes the request to the terminal app. An ad-hoc signature changes on every
build, so macOS may ask again after a rebuild.

## Signing and notarization

Not done. `build.sh` signs ad hoc (`codesign --sign -`), which is fine on the machine that built it. Distributing
the app needs a Developer ID certificate, the hardened runtime, notarization (`notarytool`) and stapling.
