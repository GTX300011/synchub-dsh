// DSH payload codec and three-way merge. Pure Node.js, no DSH imports.
//
// A synced entry value is:
//   { v: 1, present: true, config: <raw DSH override object> }
// or
//   { v: 1, present: false }        // no profile override (inherit defaults)
//
// The config object is exactly what ConfigEditor.configuration().override
// exposes. In particular a Loader !!js expression appears as { __jsExpr } and
// is kept as an atomic value: expressions travel as expressions, not as the
// machine-specific value they evaluate to.
import { createHash } from 'node:crypto';

const MISSING = Symbol('missing');

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isJsExprMarker(value) {
  return isPlainObject(value)
    && Object.keys(value).length === 1
    && typeof value.__jsExpr === 'string';
}

export function normalizeJson(value) {
  if (value === undefined) throw new Error('undefined is not JSON-serializable');
  return JSON.parse(JSON.stringify(value));
}

export function canonicalStringify(value) {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite numbers are not JSON-serializable');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalStringify).join(',') + ']';
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalStringify(value[key])).join(',') + '}';
  }
  throw new Error(`not JSON-serializable: ${typeof value}`);
}

export function hashText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// Accepts a state object and returns the canonical bytes (as a JS string) that
// are uploaded and also kept in local state as the merge base.
export function encodeState(state) {
  if (!state || typeof state.present !== 'boolean') throw new Error('invalid entry state');
  if (state.present) {
    if (!isPlainObject(state.config)) throw new Error('present entry state needs an object config');
    return canonicalStringify({ v: 1, present: true, config: normalizeJson(state.config) });
  }
  return canonicalStringify({ v: 1, present: false });
}

export function decodeState(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`invalid DSH entry payload JSON: ${error.message}`);
  }
  if (!isPlainObject(value) || value.v !== 1 || typeof value.present !== 'boolean') {
    throw new Error('unsupported DSH entry payload');
  }
  if (value.present) {
    if (!isPlainObject(value.config)) throw new Error('DSH entry payload config must be an object');
    return { present: true, config: normalizeJson(value.config) };
  }
  return { present: false };
}

function sameValue(a, b) {
  if (a === MISSING || b === MISSING) return a === b;
  return canonicalStringify(a) === canonicalStringify(b);
}

function mergeableObject(...values) {
  return values.every(value => isPlainObject(value) && !isJsExprMarker(value));
}

function pointerJoin(prefix, key) {
  return `${prefix}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

function setOwn(target, key, value) {
  // defineProperty keeps keys such as "__proto__" as ordinary data properties.
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function mergeObjects(base, local, remote, path) {
  const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
  const out = {};
  const conflicts = [];
  for (const key of keys) {
    const b = Object.hasOwn(base, key) ? base[key] : MISSING;
    const l = Object.hasOwn(local, key) ? local[key] : MISSING;
    const r = Object.hasOwn(remote, key) ? remote[key] : MISSING;
    const childPath = pointerJoin(path, key);

    if (sameValue(l, r)) {
      if (l !== MISSING) setOwn(out, key, l);
      continue;
    }
    if (sameValue(l, b)) {
      if (r !== MISSING) setOwn(out, key, r);
      continue;
    }
    if (sameValue(r, b)) {
      if (l !== MISSING) setOwn(out, key, l);
      continue;
    }
    if (mergeableObject(b, l, r)) {
      const sub = mergeObjects(b, l, r, childPath);
      if (sub.ok) setOwn(out, key, sub.value);
      else conflicts.push(...sub.conflicts);
      continue;
    }
    conflicts.push(childPath || '/');
  }
  if (conflicts.length > 0) return { ok: false, conflicts };
  return { ok: true, value: out };
}

function mergeValue(base, local, remote, path) {
  if (sameValue(local, remote)) return { ok: true, value: local };
  if (sameValue(local, base)) return { ok: true, value: remote };
  if (sameValue(remote, base)) return { ok: true, value: local };
  if (mergeableObject(base, local, remote)) return mergeObjects(base, local, remote, path);
  return { ok: false, conflicts: [path || '/'] };
}

export function statesEqual(a, b) {
  if (a.present !== b.present) return false;
  if (!a.present) return true;
  return canonicalStringify(a.config) === canonicalStringify(b.config);
}

/**
 * Three-way merge of one entry's override state.
 *
 * Rules:
 *  - unchanged side wins / non-overlapping changes are combined;
 *  - only JSON objects are merged recursively;
 *  - arrays, primitives and { __jsExpr } expression markers are atomic;
 *  - a presence/absence disagreement without a common present base is a conflict;
 *  - no conflict markers or partial writes are produced. On failure return the
 *    conflicted JSON-pointer paths and leave the caller to preserve both sides.
 *
 * @returns {{ok: true, state: {present: boolean, config?: object}} | {ok: false, conflicts: string[]}}
 */
export function mergeEntryStates(base, local, remote) {
  if (!base || !local || !remote) throw new Error('mergeEntryStates needs base, local and remote states');
  if (statesEqual(local, remote)) return { ok: true, state: normalizeLocalState(local) };
  if (statesEqual(local, base)) return { ok: true, state: normalizeLocalState(remote) };
  if (statesEqual(remote, base)) return { ok: true, state: normalizeLocalState(local) };
  if (base.present && local.present && remote.present) {
    const result = mergeValue(base.config, local.config, remote.config, '');
    if (result.ok) return { ok: true, state: { present: true, config: result.value } };
    return { ok: false, conflicts: result.conflicts };
  }
  return { ok: false, conflicts: ['/<presence>'] };
}

function normalizeLocalState(state) {
  return state.present
    ? { present: true, config: normalizeJson(state.config) }
    : { present: false };
}
