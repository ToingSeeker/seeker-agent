// App-aware hints for a dive (PRD V4-01): for apps SEEKER knows, the reliable way to work them — their keyboard
// shortcuts and documented commands, which are deterministic, before hunting for icons in a picture. Added to the
// first look of a dive message when the front app is one of them. Hints only ever name the app's own documented
// shortcuts; nothing here gets around an app's security or sign-in.
const HINTS = [
  [/^(safari|google chrome|chrome|arc|firefox|microsoft edge|brave browser)$/i, 'Browser: cmd+L focuses the address bar (type the address or search, then Return); cmd+T new tab, cmd+W close tab, cmd+[ / cmd+] back/forward, cmd+F find on the page, cmd+R reload.'],
  [/^textedit$/i, 'TextEdit: cmd+N new document, cmd+B / cmd+I / cmd+U bold/italic/underline on the selection, cmd+S save (a dialog asks where), cmd+shift+T toggles plain/rich text.'],
  [/^(pages|microsoft word|word)$/i, 'Word processor: select text first (double-click a word, triple-click a paragraph, or shift+arrows), then cmd+B/I/U; paragraph styles are in the format bar or sidebar; cmd+S saves.'],
  [/^notes$/i, 'Notes: cmd+N new note; the first line is the title; cmd+shift+T title style, cmd+shift+H heading, cmd+shift+L checklist.'],
  [/^finder$/i, 'Finder: cmd+shift+G "Go to folder" (type a path, Return), cmd+N new window, cmd+shift+N new folder, Return renames the selection, cmd+Delete moves to the Bin (asked about first).'],
  [/^(mail|microsoft outlook|outlook)$/i, 'Mail: cmd+N new message; Tab moves To → Subject → body. Sending is always asked about: prepare the message, then stop for approval.'],
  [/^(terminal|iterm2|iterm|warp|ghostty)$/i, 'A terminal: do not type commands here in a dive. If the task needs a command, stop and hand it to SEEKER\'s coding side ("code: …").'],
  [/^system settings$/i, 'System Settings: changing privacy, security or sharing settings is sensitive — describe the change and stop for the user to confirm.'],
];

/** The hint for `app`, or null. */
export const appHint = (app) => HINTS.find(([re]) => re.test(String(app ?? '').trim()))?.[1] ?? null;
