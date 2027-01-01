'use strict';

// How the runner reaches the model.

// One function, given the conversation and the tools, that returns the model's
// reply in Chat Completions shape. This is the default, through OpenAI's
// official client. `api` picks which of OpenAI's two APIs the server is spoken
// to in: 'chat' (Chat Completions, which most compatible servers offer) or
// 'responses' (the Responses API, for a server that offers only that). Pass
// `complete` to run() to use anything else.
function openaiComplete({ model, apiKey, baseURL, api = 'chat', temperature, effort }) {
  if (!model) throw new Error('run() needs a model id (opts.model), or a complete function of your own');
  if (api !== 'chat' && api !== 'responses') throw new Error(`unknown api "${api}" (expected: chat, responses)`);
  let OpenAI;
  try { OpenAI = require('openai'); } catch {
    throw new Error('the runner reaches the model through the "openai" package, which is not installed here: npm install openai');
  }
  const client = new OpenAI({ apiKey, baseURL });
  // Sent only when given: some models refuse a temperature or an effort.
  const warmth = Number.isFinite(temperature) ? { temperature } : {};
  if (api === 'chat') {
    return async ({ messages, tools, signal }) => {
      const completion = await client.chat.completions.create({ model, messages, tools, ...warmth, ...(effort ? { reasoning_effort: effort } : {}) }, { signal });
      return { message: completion.choices?.[0]?.message, usage: completion.usage };
    };
  }
  // The loop keeps its conversation in Chat Completions shape; for the
  // Responses API it is rewritten on the way out and the reply on the way back.
  // Nothing is stored on the server: the whole conversation is sent each turn.
  return async ({ messages, tools, signal }) => {
    const response = await client.responses.create({
      model,
      store: false,
      ...warmth,
      ...(effort ? { reasoning: { effort } } : {}),
      input: messages.flatMap(toResponsesItems),
      tools: tools.map(t => ({ type: 'function', ...t.function, strict: false })),
    }, { signal });
    const output = response.output || [];
    const text = output.filter(item => item.type === 'message')
      .flatMap(item => item.content || []).map(part => part.text || '').join('');
    const calls = output.filter(item => item.type === 'function_call')
      .map(item => ({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } }));
    return {
      message: { role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) },
      usage: response.usage && {
        prompt_tokens: response.usage.input_tokens,
        completion_tokens: response.usage.output_tokens,
        prompt_tokens_details: { cached_tokens: response.usage.input_tokens_details?.cached_tokens },
        cost: response.usage.cost,
      },
    };
  };
}

// The same in a few words, for the log. (Of the server only its name: an address can have a key in it.)
function describeModel({ model, baseURL = process.env.OPENAI_BASE_URL, api, temperature, effort }) {
  let host = '';
  try { host = new URL(baseURL).host; } catch { /* the one that the client knows */ }
  return [`${model}${host && ` at ${host}`}`, api === 'responses' && 'Responses API', effort && `effort ${effort}`, Number.isFinite(temperature) && `temperature ${temperature}`].filter(Boolean).join(', ');
}

// One Chat Completions message as the Responses API items that say the same.
function toResponsesItems(message) {
  if (message.role === 'tool') return [{ type: 'function_call_output', call_id: message.tool_call_id, output: message.content }];
  const items = [];
  if (Array.isArray(message.content)) {
    items.push({
      role: message.role,
      content: message.content.map(part => (part.type === 'image_url'
        ? { type: 'input_image', image_url: part.image_url.url }
        : { type: 'input_text', text: part.text })),
    });
  } else if (message.content) {
    items.push({ role: message.role, content: message.content });
  }
  for (const call of message.tool_calls || []) {
    items.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
  }
  return items;
}

// A tool call's arguments as an object, or null when they are not one.
function argsOf(call) {
  const raw = call.function?.arguments;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

// A model request uses the working time left at the start of this turn.
// Both OpenAI APIs take the signal. A custom completion may ignore it, so
// also end our wait on abort and discard any eventual reply.
async function completeBeforeDeadline(complete, request, remainingMs, timeLimit) {
  const deadline = new AbortController();
  const signal = request.signal ? AbortSignal.any([request.signal, deadline.signal]) : deadline.signal;
  let timer, onAbort;
  function arm() {
    const left = remainingMs();
    if (left <= 0) deadline.abort(timeLimit);
    // Node timers accept at most a signed 32-bit delay. Recheck the clock
    // when the timer fires, including for budgets longer than that.
    else if (Number.isFinite(left)) timer = setTimeout(arm, Math.min(2 ** 31 - 1, Math.ceil(left)));
  }
  try {
    return await new Promise((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      arm();
      signal.throwIfAborted();
      Promise.resolve(complete({ ...request, signal })).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

// The model settings a person keeps in the environment, as run() options.
function modelSettings(env = process.env) {
  const temperature = env.OPENAI_TEMPERATURE === undefined || env.OPENAI_TEMPERATURE === '' ? NaN : Number(env.OPENAI_TEMPERATURE);
  const limit = Number(env.OPENAI_CONTEXT_LIMIT);
  const share = Number(env.OPENAI_CONTEXT_SHARE);
  return {
    temperature: Number.isFinite(temperature) ? temperature : undefined,
    effort: (env.OPENAI_REASONING_EFFORT || '').trim() || undefined,
    contextLimit: Number.isInteger(limit) && limit > 0 ? limit : undefined,
    contextShare: share > 0 && share <= 1 ? share : undefined,
  };
}

module.exports = { openaiComplete, describeModel, toResponsesItems, argsOf, completeBeforeDeadline, modelSettings };
