// A dive's global hotkey and on-screen overlay, on this Mac (src/dive.mjs).
//
// While a dive works, the app it drives is in front and SEEKER's terminal is behind it: Esc there cannot be
// reached, and what SEEKER is doing cannot be seen. So for as long as a dive is on, one helper process runs:
//   overlay  a small strip at the top of the main display: what the dive is doing now ("Using the screen ·
//            click element 5"), its count of actions, and when it waits for an answer in the terminal. It
//            floats over every app and Space, lets every click through, and is left out of screenshots
//            (sharingType none), so screen_look never shows it to the model.
//   hotkey   diveHotkey (ctrl+option+d by default), pressed in any app: brings SEEKER's terminal to the front
//            and stops the step in progress, as Esc would, or the voice reading a reply aloud.
//
// The helper is JavaScript for Automation (`osascript -l JavaScript`), like src/desktop.mjs, so nothing needs a
// dependency. It reads one JSON object per line on stdin (what to show) and writes one per line on stdout
// ({ ready, trusted } once, then { hotkey: true } each time the hotkey is pressed). It ends when its stdin
// closes, so it never outlives SEEKER.
//
// Keys: the helper watches key presses with an NSEvent global monitor, which needs the terminal's
// Accessibility permission (already needed by a dive). It compares each press with the hotkey inside the
// helper and reports only a match: no other key ever reaches SEEKER. A monitor cannot swallow a key, so the
// app in front also gets the hotkey; pick a combination that app does nothing with.
import { spawn } from 'node:child_process';

/** Key codes (ANSI layout positions) of the keys a hotkey may use. */
const KEY_CODES = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, '=': 24, 9: 25, 7: 26, '-': 27, 8: 28, 0: 29, ']': 30, o: 31, u: 32,
  '[': 33, i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44, n: 45, m: 46, '.': 47, '`': 50,
  return: 36, tab: 48, space: 49, escape: 53, esc: 53,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
  f13: 105, f14: 107, f15: 113, f16: 106, f17: 64, f18: 79, f19: 80, f20: 90,
};
// NSEvent modifier flags, and how each is written.
const MODS = { ctrl: 0x40000, control: 0x40000, option: 0x80000, opt: 0x80000, alt: 0x80000, shift: 0x20000, cmd: 0x100000, command: 0x100000 };
const MOD_ORDER = [
  [0x40000, '⌃'],
  [0x80000, '⌥'],
  [0x20000, '⇧'],
  [0x100000, '⌘'],
];

export const DEFAULT_HOTKEY = 'ctrl+option+d';

/**
 * A hotkey such as "ctrl+option+d" or "f19": `{ code, mods, label }`, or null when it is not one. A key that
 * is typed (a letter, digit, space, Return…) needs ctrl, option or cmd with it, so ordinary typing never sets
 * it off; function keys may stand alone.
 */
export function parseHotkey(text) {
  const parts = String(text ?? '').toLowerCase().replace(/\s+/g, '').split('+');
  const key = parts.pop();
  if (!key || !(key in KEY_CODES)) return null;
  let mods = 0;
  for (const part of parts) {
    if (!(part in MODS)) return null;
    mods |= MODS[part];
  }
  const fn = /^f\d+$/.test(key);
  if (!fn && !(mods & (0x40000 | 0x80000 | 0x100000))) return null;
  const name = fn ? key.toUpperCase() : key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1);
  return { code: KEY_CODES[key], mods, label: MOD_ORDER.filter(([bit]) => mods & bit).map(([, mark]) => mark).join('') + name };
}

/** The diveHotkey setting as typed in /config: 'off', or a hotkey parseHotkey reads (stored lower case); undefined otherwise. */
export const parseHotkeySetting = (value) => {
  const v = String(value ?? '').trim().toLowerCase();
  if (['off', 'none', 'no', '-', ''].includes(v)) return 'off';
  return parseHotkey(v) ? v.replace(/\s+/g, '') : undefined;
};

// The helper. o = { hotkey: { code, mods } | null, overlay: bool }.
export const OVERLAY_SCRIPT = `
function run(argv) {
  var o = JSON.parse(argv[0] || '{}');
  ObjC.import('Cocoa'); ObjC.import('ApplicationServices');
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy(2); // no Dock icon, never the front app
  app.finishLaunching;
  var out = $.NSFileHandle.fileHandleWithStandardOutput;
  var emit = function (msg) { try { out.writeData($(JSON.stringify(msg) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding)); } catch (e) {} };
  // SEEKER's terminal: in front when the dive started (the user had just typed in it).
  var front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  var terminal = front && !front.isNil() ? front.processIdentifier : 0;
  var bringBack = function () {
    var t = terminal && $.NSRunningApplication.runningApplicationWithProcessIdentifier(terminal);
    if (t && !t.isNil()) t.activateWithOptions(2); // NSApplicationActivateIgnoringOtherApps
  };
  var rgba = function (r, g, b, a) { return $.NSColor.colorWithCalibratedRedGreenBlueAlpha(r, g, b, a); };
  var TONES = { work: rgba(0.36, 0.85, 0.55, 1), ask: rgba(1, 0.72, 0.2, 1), listen: rgba(0.4, 0.65, 1, 1), idle: rgba(0.6, 0.6, 0.62, 1) };
  var win = null, dot = null, label = null, hint = null;
  if (o.overlay) {
    var screen = $.NSScreen.mainScreen.visibleFrame;
    var w = Math.min(640, screen.size.width - 40), h = 34;
    var rect = $.NSMakeRect(screen.origin.x + (screen.size.width - w) / 2, screen.origin.y + screen.size.height - h - 8, w, h);
    win = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(rect, 128, 2, false); // borderless, non-activating
    win.setLevel(25); // above normal windows and floating panels
    win.setOpaque(false); win.setBackgroundColor($.NSColor.clearColor); win.setHasShadow(true);
    win.setIgnoresMouseEvents(true); // every click goes to the app underneath
    win.setCollectionBehavior(1 | 16 | 256); // every Space, stays put, over full-screen apps
    win.setSharingType(0); // left out of screenshots: screen_look never sees it
    var view = win.contentView; view.setWantsLayer(true);
    view.layer.setCornerRadius(10); view.layer.setBackgroundColor(rgba(0.07, 0.08, 0.09, 0.9).CGColor);
    dot = $.NSView.alloc.initWithFrame($.NSMakeRect(12, 12, 10, 10)); dot.setWantsLayer(true);
    dot.layer.setCornerRadius(5); dot.layer.setBackgroundColor(TONES.idle.CGColor); view.addSubview(dot);
    hint = $.NSTextField.labelWithString($(''));
    hint.setTextColor(rgba(1, 1, 1, 0.45)); hint.setFont($.NSFont.systemFontOfSize(11)); hint.setAlignment(1); // right
    hint.setFrame($.NSMakeRect(w - 172, 9, 160, 16)); view.addSubview(hint);
    label = $.NSTextField.labelWithString($('SEEKER dive'));
    label.setTextColor($.NSColor.whiteColor); label.setFont($.NSFont.systemFontOfSize(13));
    label.setLineBreakMode(4); // truncate the end
    label.setFrame($.NSMakeRect(30, 8, w - 210, 18)); view.addSubview(label);
  }
  var show = function (m) {
    if (!win) return;
    if (m.hide) return win.orderOut(null);
    if (typeof m.text === 'string') label.setStringValue($(m.text));
    if (typeof m.hint === 'string') hint.setStringValue($(m.hint));
    dot.layer.setBackgroundColor((TONES[m.tone] || TONES.idle).CGColor);
    win.orderFrontRegardless;
  };
  if (o.hotkey) {
    var MASK = 0x40000 | 0x80000 | 0x20000 | 0x100000;
    // Only a match leaves this process; no other key is reported.
    $.NSEvent.addGlobalMonitorForEventsMatchingMaskHandler(1 << 10, function (e) {
      if (e.keyCode === o.hotkey.code && (e.modifierFlags & MASK) === o.hotkey.mods && !e.isARepeat) {
        bringBack();
        emit({ hotkey: true });
      }
    });
  }
  var stdin = $.NSFileHandle.fileHandleWithStandardInput;
  var ended = false, pending = '';
  $.NSNotificationCenter.defaultCenter.addObserverForNameObjectQueueUsingBlock($.NSFileHandleReadCompletionNotification, stdin, $.NSOperationQueue.mainQueue, function (n) {
    var data = n.userInfo.objectForKey($.NSFileHandleNotificationDataItem);
    if (!data || data.isNil() || data.length == 0) { ended = true; return; }
    pending += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)) || '';
    var lines = pending.split('\\n');
    pending = lines.pop();
    for (var i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      try { var m = JSON.parse(lines[i]); if (m.activate) bringBack(); else show(m); } catch (e) {}
    }
    stdin.readInBackgroundAndNotify;
  });
  stdin.readInBackgroundAndNotify;
  emit({ ready: true, trusted: !!$.AXIsProcessTrusted() });
  while (!ended) {
    var ev = app.nextEventMatchingMaskUntilDateInModeDequeue(-1, $.NSDate.dateWithTimeIntervalSinceNow(0.25), $.NSDefaultRunLoopMode, true);
    if (ev && !ev.isNil()) app.sendEvent(ev);
  }
}`;

const MAX_TEXT = 140;

/**
 * The helper, seen from SEEKER. `start()` launches it, `show()` changes what the overlay says, `stop()` ends it.
 * `onHotkey` is called each time the hotkey is pressed; `onProblem(message)` once, when the helper cannot run or
 * the hotkey cannot be heard. `spawnImpl` is replaced in tests so no window opens.
 */
export class DiveOverlay {
  constructor({ spawnImpl = spawn, onHotkey = () => {}, onProblem = () => {} } = {}) {
    this.spawnImpl = spawnImpl;
    this.onHotkey = onHotkey;
    this.onProblem = onProblem;
    this.child = null;
    this.key = null; // the settings it was started with
    this.last = '';
    this.hotkey = null;
  }

  get running() {
    return this.child !== null;
  }

  /** Starts the helper for these settings, or restarts it when they changed. Nothing runs when both are off. */
  start({ hotkey = DEFAULT_HOTKEY, overlay = true } = {}) {
    const keys = hotkey === 'off' ? null : parseHotkey(hotkey);
    const key = JSON.stringify([keys?.code, keys?.mods, overlay]);
    if (this.child && this.key === key) return;
    this.stop();
    if (!keys && !overlay) return;
    this.key = key;
    this.hotkey = keys;
    this.last = '';
    let child;
    try {
      child = this.spawnImpl('osascript', ['-l', 'JavaScript', '-e', OVERLAY_SCRIPT, JSON.stringify({ hotkey: keys && { code: keys.code, mods: keys.mods }, overlay })], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      this.onProblem(`The dive overlay and hotkey could not start: ${err.message}`);
      return;
    }
    this.child = child;
    let buffered = '';
    let stderr = '';
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      buffered += chunk;
      const lines = buffered.split('\n');
      buffered = lines.pop();
      for (const line of lines) {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.hotkey) this.onHotkey();
        else if (msg.ready && keys && msg.trusted === false) this.onProblem(`The ${keys.label} hotkey cannot be heard until your terminal app has Accessibility (System Settings → Privacy & Security → Accessibility).`);
      }
    });
    child.stderr.on('data', (chunk) => (stderr = `${stderr}${chunk}`.slice(-400)));
    child.on('error', (err) => {
      if (this.child === child) this.child = null;
      this.onProblem(`The dive overlay and hotkey could not start: ${err.message}`);
    });
    child.on('close', (code) => {
      if (this.child !== child) return; // stopped on purpose
      this.child = null;
      if (code) this.onProblem(`The dive overlay and hotkey stopped: ${stderr.trim().split('\n').at(-1) || `osascript exit ${code}`}`);
    });
  }

  /**
   * What the overlay says: `text`, coloured by `tone` (work, ask, listen or idle). The hotkey's hint is added on
   * the right. The same thing twice is sent once.
   */
  show(text, tone = 'work') {
    if (!this.child) return;
    const t = String(text ?? '').replace(/\s+/g, ' ').trim();
    const line = JSON.stringify({ text: t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t, tone, hint: this.hotkey ? `${this.hotkey.label} stop · back to SEEKER` : '' });
    if (line === this.last) return;
    this.last = line;
    this.child.stdin.write(`${line}\n`);
  }

  /** Ends the helper: its stdin closes and it quits by itself. */
  stop() {
    const child = this.child;
    this.child = null;
    this.key = null;
    this.hotkey = null;
    if (!child) return;
    child.stdin.end();
    // Should it hang, it is not left behind.
    const kill = setTimeout(() => child.kill('SIGTERM'), 2000);
    kill.unref?.();
    child.on('close', () => clearTimeout(kill));
  }
}
