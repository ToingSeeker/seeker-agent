// The models the Seeker Dive app offers in its Model picker (`seeker dive-models`). The app runs this with the
// command in ~/.seeker/dive/companion.json, so the choice needs no terminal, and passes what was picked to
// `seeker dive-host --model <provider>:<model>` for that one dive; SEEKER's own settings are never changed.
//
// Every provider that can answer without a question (a local server that is running, a cloud provider with a key,
// the Claude Code login) is asked for its models at once, each with a time limit; one that fails is left out.
import { needsKey, providerDefs, createProvider } from '../providers.mjs';

const PER_PROVIDER = 300;

// The timer keeps the process alive on purpose: unref'd, a provider that never answers would end it with no list at all.
const withTimeout = (promise, ms) => {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

/** `provider:model` → { provider, model } when the prefix is a provider id, else null (Ollama names hold ':' too). */
export function parseModelRef(ref, config) {
  const text = String(ref ?? '').trim();
  const split = text.indexOf(':');
  if (split <= 0) return null;
  const provider = text.slice(0, split);
  const model = text.slice(split + 1).trim();
  if (!model || !providerDefs(config).some((d) => d.id === provider)) return null;
  return { provider, model };
}

/** { current, providers: [{ id, label, local, models: [name] }] } for the app's picker. */
export async function listDiveModels(config, { timeoutMs = 5000, create = createProvider } = {}) {
  const defs = providerDefs(config).filter((d) => !needsKey(d, config));
  const lists = await Promise.all(
    defs.map(async (def) => {
      try {
        const models = await withTimeout(create(def.id, config).listModels(), timeoutMs);
        const names = [...new Set(models.map((m) => m?.name).filter(Boolean))].slice(0, PER_PROVIDER);
        return names.length ? { id: def.id, label: def.label, local: Boolean(def.local), models: names } : null;
      } catch {
        return null;
      }
    }),
  );
  return { current: config.provider && config.model ? `${config.provider}:${config.model}` : '', providers: lists.filter(Boolean) };
}
