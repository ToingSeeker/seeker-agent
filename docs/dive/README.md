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
| V1-09 real-device benchmark and a fixture | `bench/dive-real.mjs` (looks only) | — (run by hand) |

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
