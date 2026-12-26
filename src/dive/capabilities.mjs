// What each kind of provider can do in a dive (PRD §7 provider capability matrix), as data rather than promises:
// whether it sees images, calls tools, takes or speaks audio, takes live video, can be cancelled mid-reply, keeps a
// session open, and how many frames a second it really takes. The dive's UI uses it to label its mode truthfully
// ("Turn-based" unless a full-duplex session is actually running) and the router to pick a route (V3-02, V3-04).
//
// `adapter: null` means SEEKER has no live adapter for it yet: it is used through its ordinary turn-based API.
// Entries are checked against the account at runtime where possible (vision/tools come from the model's own
// description, src/providers.mjs); the rest is what the provider documents.
export const CAPABILITIES = {
  ollama: { label: 'Ollama (local)', vision: 'per model', tools: 'per model', audioIn: false, audioOut: false, liveVideo: false, fullDuplex: false, cancel: true, persistentSession: false, frameRate: null, local: true, adapter: null, note: 'Offline; grounding quality, latency and heat depend on the model — benchmark before relying on it.' },
  llamacpp: { label: 'llama.cpp (local)', vision: 'per model', tools: 'per model', audioIn: false, audioOut: false, liveVideo: false, fullDuplex: false, cancel: true, persistentSession: false, frameRate: null, local: true, adapter: null, note: 'Offline.' },
  lmstudio: { label: 'LM Studio (local)', vision: 'per model', tools: 'per model', audioIn: false, audioOut: false, liveVideo: false, fullDuplex: false, cancel: true, persistentSession: false, frameRate: null, local: true, adapter: null, note: 'Offline.' },
  anthropic: { label: 'Anthropic', vision: true, tools: true, audioIn: false, audioOut: false, liveVideo: false, fullDuplex: false, cancel: true, persistentSession: false, frameRate: null, local: false, adapter: null, note: 'Screenshots per step through tool results; no full-duplex video.' },
  'claude-code': { label: 'Claude Code', vision: true, tools: true, audioIn: false, audioOut: false, liveVideo: false, fullDuplex: false, cancel: true, persistentSession: true, frameRate: null, local: false, adapter: null, note: 'Its own tool loop; the first look is not attached to the message.' },
  openai: { label: 'OpenAI', vision: true, tools: true, audioIn: 'realtime models', audioOut: 'realtime models', liveVideo: false, fullDuplex: 'Realtime API (not wired in SEEKER yet)', cancel: true, persistentSession: 'Responses WebSocket (not wired yet)', frameRate: null, local: false, adapter: null, note: 'Realtime takes images, which is not unlimited live video.' },
  google: { label: 'Google Gemini', vision: true, tools: true, audioIn: 'Live API', audioOut: 'Live API', liveVideo: 'Live API at about 1 frame/s (not wired yet)', fullDuplex: 'Live API (not wired yet)', cancel: true, persistentSession: false, frameRate: 1, local: false, adapter: null, note: 'Live video is sampled at about 1 FPS: not a fast visual loop on its own.' },
};

const UNKNOWN = { label: 'Unknown provider', vision: 'per model', tools: 'per model', audioIn: false, audioOut: false, liveVideo: false, fullDuplex: false, cancel: true, persistentSession: false, frameRate: null, local: false, adapter: null, note: '' };

/** The capabilities of a provider id (unknown ones are assumed turn-based and cloud). */
export const capabilitiesOf = (id) => ({ id, ...(CAPABILITIES[id] ?? UNKNOWN) });

/**
 * How the dive's interaction should be labelled: 'live' only when a full-duplex adapter is actually running —
 * never from what a provider could do in theory (V3-02, §10 "no misleading live label").
 */
export function interactionLabel(id, { adapterRunning = false } = {}) {
  const caps = capabilitiesOf(id);
  if (adapterRunning && caps.adapter) return { live: true, label: 'Live' };
  return { live: false, label: 'Turn-based', why: caps.fullDuplex ? `${caps.label} can do full duplex, but SEEKER talks to it turn by turn` : `${caps.label} works turn by turn` };
}

/** The dive profiles (V3-09): what each changes. */
export const PROFILES = {
  balanced: 'the conversation model plans long tasks, diveModel (if set) does short steps',
  fast: 'diveModel for every step, even long tasks; fewer looks — quicker, and a cloud diveModel can cost more',
  local: 'only local models: the dive refuses to start on a cloud provider, and never falls back to one',
};

/** Why a dive may not run under `profile` with this provider, or null. */
export function profileRefusal(profile, { provider = null, diveProvider = null } = {}) {
  if (profile !== 'local') return null;
  const cloud = [provider, diveProvider].filter(Boolean).find((p) => !p.local);
  return cloud ? `diveProfile is local, but ${cloud.label ?? cloud.id} is a cloud provider. Switch to a local model (/model) or set diveProfile to balanced.` : null;
}
