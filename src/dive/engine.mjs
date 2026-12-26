// Which engine sees and drives the screen in a dive (the diveEngine setting, PRD V2-11):
//   legacy  screencapture + sips + osascript (src/desktop.mjs Desktop), what dives have always used
//   native  the Seeker Dive companion app (src/dive/native-desktop.mjs): ScreenCaptureKit, AX and CGEvent in a
//           process that stays running, over the local socket of protocol/dive-ipc-v1.md
//   auto    native when the companion is installed and answers, legacy otherwise
// The choice is made once, when the dive starts. If the native engine fails during a dive, the dive stops there:
// it never carries on with the other engine in the middle of an action. The user starts again (or switches).
import { Desktop, desktop as sharedDesktop, setDesktop } from '../desktop.mjs';

export const ENGINES = ['legacy', 'native', 'auto'];

/**
 * The Desktop a dive should use for `config.diveEngine`. For 'native' a companion that cannot start throws; 'auto'
 * falls back to legacy and says why in `.fallback`.
 */
export async function desktopFor(config = {}, { connect, mode = 'drive' } = {}) {
  const wanted = ENGINES.includes(config.diveEngine) ? config.diveEngine : 'legacy';
  if (wanted === 'legacy') return new Desktop();
  try {
    const { NativeDesktop } = await import('./native-desktop.mjs');
    return await NativeDesktop.open({ config, connect, mode });
  } catch (err) {
    if (wanted === 'native') throw err;
    const legacy = new Desktop();
    legacy.fallback = `The Seeker Dive app could not be used (${err.message}), so this dive uses the legacy engine.`;
    return legacy;
  }
}

/**
 * Puts the engine for a starting dive in place as the screen tools' Desktop. Returns { desktop, notice }: notice is
 * a sentence to show when auto fell back. A previous native engine is closed first.
 */
export async function useEngine(config = {}, opts = {}) {
  const before = sharedDesktop();
  const d = await desktopFor(config, opts);
  if (before !== d) await before?.close?.();
  setDesktop(d);
  return { desktop: d, notice: d.fallback ?? null };
}

/** Back to the legacy engine when a dive ends (the native engine's session and capture are stopped). */
export async function releaseEngine() {
  const d = sharedDesktop();
  if (d?.engine === 'native') {
    setDesktop(null);
    await d.close?.();
  }
}
