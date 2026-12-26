# Seeker Dive: what is built, what was measured, what is left

This is the state of the Dive roadmap (PRD V1–V4, 26 December 2026) in this repository. It says what was
measured and what was not; numbers without a measurement are not claimed.

## V1 — stabilized CLI

| Requirement | Where | Test |
|---|---|---|
| V1-01 commands kept (`/dive`, `/dive off`, `seeker dive`) | `src/commands.mjs`, `src/cli.mjs` | `test/dive.test.mjs` |
| V1-02 dry-run / guide / drive enforced outside the prompt | `src/dive.mjs diveRefusal` (permission check) | `test/dive.test.mjs`, `test/dive-realtime.test.mjs` |
| V1-03 vision discovery, `diveLean`, `diveModel` with fallback | `src/agent.mjs` | `test/desktop.test.mjs` |
| V1-04 stage timings, monotonic | `src/dive/telemetry.mjs`, spans in `src/desktop.mjs`, `agent.mjs`, `permissions.mjs` | `test/dive-telemetry.test.mjs` |
| V1-05 bounded AX, frame-only fallback, partial marked | `src/desktop.mjs` (`AX_MS`, `FRAME_ONLY`) | `test/dive-telemetry.test.mjs` |
| V1-06 no obsolete element ids | `src/desktop.mjs` (`STALE_CONTROLS`, batch aiming rule) | `test/dive-telemetry.test.mjs` |
| V1-07 stop is never reported as done | `src/desktop.mjs` (batch abort), `agent.mjs lastTurn`, record `outcome` | `test/dive-telemetry.test.mjs` |
| V1-08 text-only metrics | `~/.seeker/dive/metrics.jsonl` (`diveMetrics`) | `test/dive-telemetry.test.mjs` |
| V1-09 real-device benchmark and a fixture | `bench/dive-real.mjs` (looks only), fixture: `SeekerDive --fixture` | — (run by hand) |

### Baseline measured on the reference Mac

M1 Max, 64 GB, macOS 27.2, legacy engine, SEEKER's terminal in front, `node bench/dive-real.mjs --reps 10`:

| Stage | P50 | P95 |
|---|---|---|
| screenshot (`screencapture`) | 362 ms | 504 ms |
| shrink (`sips`) | 118 ms | 123 ms |
| controls (`osascript` JXA walk) | 4,402 ms | 4,511 ms (2 of 10 hit the 3 s budget) |
| one look | 4,519 ms | 4,864 ms |

Not measured yet: model time and time to first action on real models, end-to-end task duration, cold vs warm
model, network conditions. The offline benchmark (`bench/dive-speed.mjs`) uses fixture values and is labelled
simulated in its JSON/CSV output; do not compare it with real runs.

## V2 — native companion

Node side: `src/dive/native-client.mjs`, `native-desktop.mjs`, `native-bridge.mjs`, `engine.mjs`, `host.mjs`;
tests in `test/dive-native.test.mjs` (a fake companion on a scratch socket). Swift side: `native/SeekerDive`.
Contract: `protocol/dive-ipc-v1.md`. `diveEngine` defaults to `legacy`; `native` is opt-in beta.

Measured on the same Mac (`node bench/dive-real.mjs --engine native|legacy --reps 30`, a picture every look):

| One look | P50 | P95 |
|---|---|---|
| legacy (screencapture + sips + JXA) | 4,236 ms | 4,393 ms |
| native (newest SCK frame + AX cache) | 16 ms | 33 ms |

The native AX figure there is mostly cache hits (the screen was still); uncached `ax.snapshot` measured 37 ms
(Safari, 150 controls) to 415 ms. End to end through SEEKER's native engine on the fixture window: click a field,
type, click Send, each followed by a look — 1.5 s for the three, verified by the field's value and the "Sent"
label; an action carrying an old intent revision was refused by the companion.

Known: on a display where something always animates, `wait.until stable` never holds, so the wait after an action
is capped at the legacy 400 ms pause (never slower than legacy, not faster there either).

Not done: Developer ID signing and notarization (the build is ad-hoc signed), a supported-macOS audit beyond the
reference Mac.

## V3 — realtime interaction

Built: task state model and intent revisions (`src/dive/session.mjs`), router (`router.mjs`), capability registry
with truthful labels (`capabilities.mjs`), profiles and spend cap, single input writer, on-device speech with
barge-in, early reversible actions and steering (`native-bridge.mjs`); tests in `test/dive-realtime.test.mjs`.
Corrections (`router.mjs isCorrection`) stop the step on the partial transcript and run the sentence next; an
instruction the provider cannot take mid-step is redirected the same way instead of being dropped; Claude Code takes
steers in its running query (`claude-code.mjs`, priority `next`; `test/claude-code-steer.test.mjs`).

Not done: full-duplex provider adapters (OpenAI Realtime, Gemini Live, Responses WebSocket). This machine has no
key for them, so nothing could be verified; every dive is labelled Turn-based. The V3 release gate ("continuous
interaction with at least one real-time provider") is therefore **not met**.

## V4 — adaptive and remote

Built: recipes (`recipes.mjs`), app hints (`apps.mjs`), preferences (`memory.mjs`), audit, export and the diveModel
breaker (`audit.mjs`), display choice for native dives, per-dive phone scope (`/dive remote`); tests in
`test/dive-adaptive.test.mjs`.

Not done: remote input (Drive from the phone) — deliberately not built; adaptive A/B routing beyond the breaker;
cross-display planning (one display per dive).
