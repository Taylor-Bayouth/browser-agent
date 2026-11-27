'use strict';

// Validate Action[] against the registry and a snapshot's lookup table.
//
// Returns { ok: Action[], errors: { action, error }[] } — never throws. The
// caller hands each error back to the model as the tool result, so the wording
// is written for the model to act on.

const REF_RE = /^@[etrv]\d+$/;

// The model occasionally emits a ref without its leading "@" (e.g. "e4" or
// "t2"), which is otherwise a well-formed ref. Coerce that one case to the
// canonical form so a missing "@" doesn't cost a wasted turn. Anything else is
// left untouched for REF_RE to reject.
function normalizeRef(ref) {
  return typeof ref === 'string' && /^[etrv]\d+$/.test(ref) ? '@' + ref : ref;
}

function checkArgs(args, spec) {
  const enums = spec.argEnums || {};
  const aliases = spec.argAliases || {};
  const rules = spec.argRules || {};
  // A value from a list of allowed ones, matched without regard to case
  // ("enter" and "Enter" are the same key), or by another spelling of it (a
  // model may say "Cmd" for Command). Returns the value in the spelling the
  // tool defines — so that everything after this point sees one spelling — or
  // undefined when it is not one of them.
  const allowedValue = (key, value) => {
    const lower = String(value).toLowerCase();
    const match = enums[key].find(v => String(v).toLowerCase() === lower);
    return match !== undefined ? match : aliases[key]?.[lower];
  };
  for (const [key, type] of Object.entries(spec.args || {})) {
    const optional = type.endsWith('?');
    const baseType = optional ? type.slice(0, -1) : type;
    const value = args ? args[key] : undefined;
    if (value === undefined || value === null) {
      if (!optional) return `missing required arg "${key}" (${baseType})`;
      continue;
    }
    if (baseType === 'string' && typeof value !== 'string') return `arg "${key}" must be string, got ${typeof value}`;
    if (baseType === 'number' && typeof value !== 'number') return `arg "${key}" must be number, got ${typeof value}`;
    if (baseType === 'boolean' && typeof value !== 'boolean') return `arg "${key}" must be boolean, got ${typeof value}`;
    if (baseType === 'string[]') {
      if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) return `arg "${key}" must be a list of strings`;
      if (enums[key]) {
        const spelled = value.map(v => allowedValue(key, v));
        const bad = value.find((v, i) => spelled[i] === undefined);
        if (bad !== undefined) return `arg "${key}" may hold only ${enums[key].join(', ')}; got "${bad}"`;
        args[key] = [...new Set(spelled)];
      }
    } else if (enums[key]) {
      const spelled = allowedValue(key, value);
      if (spelled === undefined) return `arg "${key}" must be one of ${enums[key].join(', ')}; got "${value}"`;
      args[key] = spelled;
    }
    if (rules[key]) {
      const ruled = rules[key](args[key]);
      if (ruled.error) return ruled.error;
      args[key] = ruled.value;
    }
  }
  // Extra args are tolerated — models sometimes pass redundant fields, and the
  // executor ignores them.
  return null;
}

function validate(actions, lookup, registry) {
  const ok = [];
  const errors = [];

  if (!Array.isArray(actions)) {
    return { ok, errors: [{ action: actions, error: 'actions must be an array' }] };
  }

  for (const action of actions) {
    if (!action || typeof action !== 'object' || Array.isArray(action)) {
      errors.push({ action, error: 'action must be an object' });
      continue;
    }
    const verb = action.verb;
    // Own enumerable keys only, so names like "toString" are never an action.
    const spec = typeof verb === 'string' && Object.prototype.propertyIsEnumerable.call(registry, verb) ? registry[verb] : null;

    if (!spec) {
      errors.push({ action, error: `unknown action "${verb}" (available: ${Object.keys(registry).join(', ')})` });
      continue;
    }

    // requiresRef: the ref is mandatory. optionalRef: the action accepts a ref
    // but works without one (take_screenshot crops to the ref when given,
    // captures the whole viewport when not). In both cases, a ref that IS
    // present must be well-formed, of an allowed type, and in the snapshot.
    const refPresent = action.ref != null && action.ref !== '';
    if (spec.requiresRef || (spec.optionalRef && refPresent)) {
      const ref = normalizeRef(action.ref);
      if (ref !== action.ref) action.ref = ref;  // canonicalize for executor + lookup
      if (!ref) {
        if (spec.requiresRef) { errors.push({ action, error: `"${verb}" requires a ref from the page listing` }); continue; }
      } else {
        if (typeof ref !== 'string' || !REF_RE.test(ref)) {
          errors.push({ action, error: `ref "${ref}" is not a ref: copy one exactly from the page listing, such as @e12` });
          continue;
        }
        const refType = ref[1];
        if (!spec.refType.includes(refType)) {
          errors.push({ action, error: `"${verb}" requires ref type ${spec.refType.map(t => '@' + t).join(' or ')}, got "${ref}"` });
          continue;
        }
        if (!(ref in lookup)) {
          errors.push({ action, error: `ref "${ref}" is not on the current page: what it named is gone or has changed. Use a ref from the newest page listing, or read the page again` });
          continue;
        }
      }
    } else if (refPresent && !spec.requiresRef && !spec.optionalRef) {
      // A ref on an action that takes none is ignored rather than rejected.
      delete action.ref;
    }

    const argErr = checkArgs(action.args, spec);
    if (argErr) { errors.push({ action, error: argErr }); continue; }

    ok.push(action);
  }

  return { ok, errors };
}

module.exports = { validate, REF_RE, normalizeRef };
