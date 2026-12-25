// Three-way merge for the DSH plugin inventory (`synchub/plugins`).
//
// The SyncHub server intentionally treats this key as opaque data. The DSH
// adapter, however, understands its `{ v: 1, bundles: [...] }` shape and can
// safely auto-merge routine concurrent plugin updates:
//   - changes on different bundles merge independently;
//   - a version-only upgrade (same enabled flag and compatible source) wins
//     over an older version of the same bundle;
//   - removals, enabled toggles, source/repository changes and conflicting
//     additions are never guessed. Those remain manual conflicts.
//
// The output is the same canonical JSON format as buildLocalManifest().

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_BUNDLES = 200;
const NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseBundle(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { name, source, enabled } = raw;
  const version = raw.version ?? '';
  if (typeof name !== 'string' || name === 'synchub-dsh' || name.startsWith('@deepseek-ai/')) return null;
  if (name.length > 214 || !NAME_RE.test(name)) return null;
  if (typeof source !== 'string' || !source.trim() || source.length > 2048) return null;
  if (/^(?:file:|link:|workspace:)/i.test(source) || /^(?:\/|\\|\.\/|\.\.\/|~[\\/])/.test(source) || /^[A-Za-z]:[\\/]/.test(source)) return null;
  if (typeof version !== 'string' || version.length > 128) return null;
  if (typeof enabled !== 'boolean') return null;
  return { name, source: source.trim(), version, enabled };
}

function parseManifest(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.bundles) || parsed.bundles.length > MAX_BUNDLES) return null;
  const map = new Map();
  for (const raw of parsed.bundles) {
    const bundle = parseBundle(raw);
    if (!bundle || map.has(bundle.name)) return null;
    map.set(bundle.name, bundle);
  }
  return map;
}

function canonicalText(bundles) {
  const sorted = [...bundles].sort((a, b) => a.name.localeCompare(b.name));
  return JSON.stringify({
    v: 1,
    bundles: sorted.map(bundle => ({
      name: bundle.name, source: bundle.source, version: bundle.version, enabled: bundle.enabled,
    })),
  });
}

function same(a, b) {
  if (a === undefined || b === undefined) return a === b;
  return a.name === b.name && a.source === b.source && a.version === b.version && a.enabled === b.enabled;
}

function parseVersion(value) {
  const m = SEMVER_RE.exec(String(value ?? ''));
  if (!m) return null;
  return {
    nums: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split('.') : [],
  };
}

export function compareSemver(a, b) {
  const va = parseVersion(a), vb = parseVersion(b);
  if (!va || !vb) return null;
  for (let i = 0; i < 3; i++) if (va.nums[i] !== vb.nums[i]) return va.nums[i] < vb.nums[i] ? -1 : 1;
  if (!va.pre.length && !vb.pre.length) return 0;
  if (!va.pre.length) return 1;
  if (!vb.pre.length) return -1;
  for (let i = 0; i < Math.max(va.pre.length, vb.pre.length); i++) {
    if (va.pre[i] === undefined) return -1;
    if (vb.pre[i] === undefined) return 1;
    const an = /^\d+$/.test(va.pre[i]), bn = /^\d+$/.test(vb.pre[i]);
    if (an && bn) { const d = Number(va.pre[i]) - Number(vb.pre[i]); if (d) return d < 0 ? -1 : 1; }
    else if (an !== bn) return an ? -1 : 1;
    else if (va.pre[i] !== vb.pre[i]) return va.pre[i] < vb.pre[i] ? -1 : 1;
  }
  return 0;
}

function registrySource(name, version) {
  return `${name}@${version}`;
}

function gitPrefix(source) {
  if (!/^(?:github:|gitlab:|https?:\/\/)/i.test(source)) return null;
  const hash = source.lastIndexOf('#');
  return hash > 0 ? source.slice(0, hash) : source;
}

// True only when `next` is a strict newer semver of the same bundle with the
// enabled flag untouched and a source that is still compatible with the
// bundle's original registry package or Git repository.
function isVersionOnlyUpgrade(base, next, name) {
  if (!base || !next) return false;
  if (next.enabled !== base.enabled) return false;
  if (next.version === base.version) return false;
  const cmp = compareSemver(next.version, base.version);
  if (cmp === null || cmp <= 0) return false;
  const baseRegistry = base.source === registrySource(name, base.version);
  const nextRegistry = next.source === registrySource(name, next.version);
  if (baseRegistry) return nextRegistry;
  const baseGit = gitPrefix(base.source);
  const nextGit = gitPrefix(next.source);
  if (baseGit !== null || nextGit !== null) return baseGit !== null && baseGit === nextGit;
  // Version metadata changed without a source edit is safe; an unrelated
  // source switch is not.
  return next.source === base.source && cmp > 0;
}

/**
 * Merge three manifest texts from a SyncHub conflict record.
 * Returns { ok: true, text, bundles, decisions, summary } or
 *         { ok: false, reason, conflicts }.
 */
export function mergePluginManifests({ baseText, remoteText, candidateText }) {
  const base = parseManifest(baseText);
  const remote = parseManifest(remoteText);
  const candidate = parseManifest(candidateText);
  if (!base || !remote || !candidate) {
    return { ok: false, reason: 'manifest snapshot is missing or malformed' };
  }
  const names = [...new Set([...base.keys(), ...remote.keys(), ...candidate.keys()])].sort((a, b) => a.localeCompare(b));
  const bundles = [];
  const decisions = [];
  const conflicts = [];
  for (const name of names) {
    const b = base.get(name), r = remote.get(name), c = candidate.get(name);
    let chosen;
    let decision;
    if (same(r, c)) {
      chosen = c;
      if (!same(b, r)) decision = `both => ${chosen?.version ?? 'removed'}`;
    } else if (same(r, b)) {
      chosen = c;
      decision = `local => ${chosen?.version ?? 'removed'}`;
    } else if (same(c, b)) {
      chosen = r;
      decision = `remote => ${chosen?.version ?? 'removed'}`;
    } else if (!b || !r || !c) {
      conflicts.push(`${name}: concurrent add/remove/edit`);
      continue;
    } else {
      const rUp = isVersionOnlyUpgrade(b, r, name);
      const cUp = isVersionOnlyUpgrade(b, c, name);
      if (rUp && cUp) {
        const cmp = compareSemver(c.version, r.version);
        if (cmp > 0) { chosen = c; decision = `local ${c.version} > remote ${r.version}`; }
        else if (cmp < 0) { chosen = r; decision = `remote ${r.version} > local ${c.version}`; }
        else { conflicts.push(`${name}: different sources at the same version`); continue; }
      } else {
        conflicts.push(`${name}: both sides changed enabled/source or non-version fields`);
        continue;
      }
    }
    if (chosen) bundles.push(chosen);
    if (decision) decisions.push({ name, decision, version: chosen?.version ?? '' });
  }
  if (conflicts.length) {
    return { ok: false, reason: conflicts.join('; '), conflicts };
  }
  const text = canonicalText(bundles);
  const summary = decisions.length
    ? decisions.map(d => `${d.name} ${d.decision}`).join('; ')
    : 'already converged';
  return { ok: true, text, bundles: JSON.parse(text).bundles, decisions, summary };
}
