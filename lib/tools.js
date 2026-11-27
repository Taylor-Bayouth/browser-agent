'use strict';

// The model-facing interface, in OpenAI's function-calling schema. Nothing in
// here talks to a model: it only describes the browser's actions as tool
// definitions, reads tool calls, and shapes the answers. Whatever connects to
// the model — an OpenAI client, a compatible server, an agent framework — lives
// outside this repo and passes these objects through.
//
// OpenAI has two wire formats for the same thing; both are supported:
//
//   'chat' — Chat Completions (the one compatible servers implement)
//     definition  { type: 'function', function: { name, description, parameters } }
//     call        { id, type: 'function', function: { name, arguments } }
//     answer      { role: 'tool', tool_call_id, content }
//
//   'responses' — Responses API
//     definition  { type: 'function', name, description, parameters, strict: false }
//     call        { type: 'function_call', call_id, name, arguments }
//     answer      { type: 'function_call_output', call_id, output }
//
// `arguments` may be the JSON string OpenAI sends or an already-parsed object.

const ACTIONS = require('./actions');

const FORMATS = ['chat', 'responses'];

function assertFormat(format) {
  if (!FORMATS.includes(format)) {
    throw new Error(`unknown tool format "${format}" (expected: ${FORMATS.join(', ')})`);
  }
}

// JSON Schema for one action's arguments, derived from the registry.
function parametersFor(spec) {
  const properties = {};
  const required = [];
  if (spec.requiresRef || spec.optionalRef) {
    const kinds = spec.refType.map(t => '@' + t).join(' or ');
    properties.ref = {
      type: 'string',
      description: `A ref copied exactly from the current page listing (${kinds}), for example @${spec.refType[0]}12.`,
    };
    if (spec.requiresRef) required.push('ref');
  }
  for (const [name, type] of Object.entries(spec.args || {})) {
    const optional = type.endsWith('?');
    const base = optional ? type.slice(0, -1) : type;
    const allowed = spec.argEnums && spec.argEnums[name] ? [...spec.argEnums[name]] : null;
    // A list ('string[]') is an array of strings, each one of the allowed values when there are any.
    const property = base === 'string[]'
      ? { type: 'array', items: allowed ? { type: 'string', enum: allowed } : { type: 'string' } }
      : { type: base, ...(allowed ? { enum: allowed } : {}) };
    if (spec.argDocs && spec.argDocs[name]) property.description = spec.argDocs[name];
    properties[name] = property;
    if (!optional) required.push(name);
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

// Tool definitions for every action in the registry.
function toolDefinitions(format = 'chat', registry = ACTIONS) {
  assertFormat(format);
  return Object.entries(registry).map(([name, spec]) => {
    const fn = { name, description: spec.description || '', parameters: parametersFor(spec) };
    // The Responses API wants `strict` spelled out, and treats a function as
    // strict when it is left out. Strict mode requires every property to be
    // listed as required, which optional arguments (clear, submit, amount, ref)
    // are not — so it is switched off explicitly.
    return format === 'chat' ? { type: 'function', function: fn } : { type: 'function', ...fn, strict: false };
  });
}

// Read one tool call. Never throws: a malformed call comes back with `error`
// set, so the caller can still answer it (the id and format are recovered
// whenever they can be) instead of leaving the model's call unanswered.
// Returns { id, format, name, args, error }.
function parseToolCall(toolCall) {
  const out = { id: null, format: 'chat', name: null, args: {}, error: null };
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) {
    out.error = 'tool call must be an object';
    return out;
  }
  const fn = toolCall.function && typeof toolCall.function === 'object' ? toolCall.function : null;
  if (!fn && (toolCall.type === 'function_call' || toolCall.call_id != null)) out.format = 'responses';
  out.id = (out.format === 'responses' ? (toolCall.call_id ?? toolCall.id) : toolCall.id) ?? null;

  const name = fn ? fn.name : toolCall.name;
  if (typeof name !== 'string' || !name) {
    out.error = 'tool call has no function name';
    return out;
  }
  out.name = name;

  const raw = fn ? fn.arguments : toolCall.arguments;
  let args = raw;
  if (raw == null || raw === '') {
    args = {};
  } else if (typeof raw === 'string') {
    try { args = JSON.parse(raw); }
    catch { out.error = `arguments for "${name}" are not valid JSON`; return out; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    out.error = `arguments for "${name}" must be a JSON object`;
    return out;
  }
  out.args = args;
  return out;
}

// Turn parsed arguments into the Action the validator and executor consume:
// `ref` is lifted out, everything else stays in `args`.
function toAction(name, args) {
  const { ref, ...rest } = args || {};
  const action = { kind: 'action', verb: name, args: rest };
  if (ref != null && ref !== '') action.ref = ref;
  return action;
}

// The message (chat) or item (responses) that answers a tool call.
function toolAnswer(format, id, content) {
  assertFormat(format);
  return format === 'chat'
    ? { role: 'tool', tool_call_id: id, content }
    : { type: 'function_call_output', call_id: id, output: content };
}

module.exports = { toolDefinitions, parseToolCall, toAction, toolAnswer, parametersFor, FORMATS };
