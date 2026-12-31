'use strict';

// The settings under Settings on the start page (./ui.js): the ones the
// `browser-agent` command reads from .env, where the page saves them (./envfile.js).
//
//   name   its name in .env
//   is     whether a value will do, for one that not every text will do for.
//          If it does not, `must` says what is wrong

const { saveSettings } = require('./envfile');

const SETTINGS = {
  model: { name: 'OPENAI_MODEL' },
  apiKey: { name: 'OPENAI_API_KEY' },
  baseURL: { name: 'OPENAI_BASE_URL', is: (v) => URL.canParse(v) && /^https?:$/.test(new URL(v).protocol), must: 'the server address must start with http:// or https://' },
  api: { name: 'OPENAI_API', is: (v) => ['chat', 'responses'].includes(v), must: 'the API is chat or responses' },
  temperature: { name: 'OPENAI_TEMPERATURE', is: (v) => v >= 0 && v <= 2, must: 'the temperature is a number from 0 to 2' },
  effort: { name: 'OPENAI_REASONING_EFFORT' },
  contextLimit: { name: 'OPENAI_CONTEXT_LIMIT', is: (v) => Number.isInteger(+v) && v > 0, must: 'the context window is a whole number of tokens' },
  contextShare: { name: 'OPENAI_CONTEXT_SHARE', is: (v) => v > 0 && v <= 1, must: 'the share of the context window is more than 0 and at most 1' },
  runsDir: { name: 'BROWSER_AGENT_RUNS_DIR' },
  viewPort: { name: 'VIEW_PORT', is: (v) => Number.isInteger(+v) && v >= 1024 && v <= 65535, must: 'the port for the phone page is a number from 1024 to 65535' },
  chromePath: { name: 'BROWSER_AGENT_CHROME_PATH' },
};

// A model server's address in one spelling, to tell two apart. No address is OpenAI's.
const serverOf = (address) => String(address ?? '').trim().replace(/\/+$/, '') || 'https://api.openai.com/v1';

// What the page shows of them: that there is a key, and never the key itself.
function shownSettings(env) {
  const { apiKey, ...shown } = Object.fromEntries(Object.entries(SETTINGS).map(([field, { name }]) => [field, env[name] || '']));
  return { ...shown, api: shown.api === 'responses' ? 'responses' : 'chat', keySet: Boolean(apiKey) };
}

// The port the phone page is to be served on, or null for none.
const viewPortOf = ({ [SETTINGS.viewPort.name]: port }) => (SETTINGS.viewPort.is(port) ? Number(port) : null);

// Save what was filled in, in the file and in `env`. A field that is not there stays
// as it is, and an empty one takes the setting out. (Not the key, which the page never
// has: it goes when that is asked for, by removeKey.)
function saveForm(form, env, envFile) {
  const changes = {};
  for (const [field, { name, is, must }] of Object.entries(SETTINGS)) {
    const value = String(form[field] ?? '').trim();
    if (form[field] === undefined || (field === 'apiKey' && !value)) continue;
    if (value && is && !is(value)) throw new Error(must);
    changes[name] = value;
  }
  if (changes.OPENAI_API === 'chat') changes.OPENAI_API = '';   // which is what no setting means
  // A key is one server's. When the address changes and no key came with it, the saved
  // key is taken out, not left to be sent to a server it was not made for.
  const moved = changes.OPENAI_BASE_URL !== undefined && serverOf(changes.OPENAI_BASE_URL) !== serverOf(env.OPENAI_BASE_URL);
  if (!changes.OPENAI_API_KEY && (moved || form.removeKey === true)) changes.OPENAI_API_KEY = '';
  saveSettings(envFile, changes);
  for (const [name, value] of Object.entries(changes)) { if (value) env[name] = value; else delete env[name]; }
}

// The ids of the models a server has, by what is filled in, or else what is saved: a
// check of the address and the key before a run needs them. `get` is fetch.
async function modelsOf(form, env, get) {
  const server = serverOf(form.baseURL ?? env.OPENAI_BASE_URL);
  if (!SETTINGS.baseURL.is(server)) throw new Error(SETTINGS.baseURL.must);
  // The key that was typed; or the saved one, for the server it was saved for and no other.
  const saved = form.removeKey === true || server !== serverOf(env.OPENAI_BASE_URL) ? '' : env.OPENAI_API_KEY;
  const key = String(form.apiKey ?? '').trim() || saved;
  const ask = (what) => get(`${server}/${what}`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(10000) });
  let res;
  try {
    res = await ask('models');
    // OpenRouter shows its models to everyone, so that says nothing of the key. What it knows of the key does.
    if (res.ok && /(^|\.)openrouter\.ai$/.test(new URL(server).hostname)) {
      const known = key ? await ask('key') : { status: 401 };
      if (known.status === 401 || known.status === 403) res = known;
    }
  } catch (err) {
    throw new Error(err?.name === 'TimeoutError' ? 'the server did not answer in 10 seconds' : `the server could not be reached: ${err?.cause?.message || err?.message || err}`);
  }
  if (res.status === 401 || res.status === 403) throw new Error(key ? 'the server refused the key' : 'the server wants a key');
  if (!res.ok) throw new Error(`the server answered with an error (${res.status})`);
  let list = [];
  try { const data = await res.json(); list = Array.isArray(data) ? data : data?.data || data?.models || []; } catch { /* reached, but it lists nothing readable */ }
  const ids = [...new Set(list.map(m => (typeof m === 'string' ? m : m?.id || m?.name)).filter(id => typeof id === 'string' && id && id.length <= 200))];
  return ids.sort().slice(0, 2000);
}

module.exports = { shownSettings, viewPortOf, saveForm, modelsOf };
