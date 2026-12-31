// Opt-in DSH plugin bundle synchronization. This module never edits profile
// manifests or node_modules directly: every mutation goes through the
// official PluginManager service injected by DSH.
import { createHash, randomUUID } from 'node:crypto';

import { SyncHubError } from './client.mjs';
import { mergePluginManifests } from './plugin_merge.mjs';

export const PLUGIN_SYNC_KEY = 'synchub/plugins';
export const PLUGIN_MANIFEST_VERSION = 1;
export const SELF_BUNDLE_NAME = 'synchub-dsh';

const NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const MAX_BUNDLES = 200;
const MAX_MANIFEST_BYTES = 256 * 1024;

export function isPortableSource(source) {
  if (typeof source !== 'string') return false;
  const value = source.trim();
  if (!value || value.length > 2048) return false;
  if (/^(?:file:|link:|workspace:)/i.test(value)) return false;
  if (/^(?:\/|\\|\.\/|\.\.\/|~[\\/])/.test(value)) return false;
  if (/^[A-Za-z]:[\\/]/.test(value)) return false;
  return true;
}

export function allowedBundleName(name) {
  return typeof name === 'string'
    && name !== SELF_BUNDLE_NAME
    && !name.startsWith('@deepseek-ai/')
    && name.length <= 214
    && NAME_RE.test(name);
}

function canonicalManifest(bundles) {
  const sorted = [...bundles].sort((left, right) => left.name.localeCompare(right.name));
  return JSON.stringify({
    v: PLUGIN_MANIFEST_VERSION,
    bundles: sorted.map(bundle => ({
      name: bundle.name,
      source: bundle.source,
      version: bundle.version,
      enabled: bundle.enabled,
    })),
  });
}

export function hashManifest(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

export function buildLocalManifest(bundles, allow) {
  const allowed = new Set(allow);
  const entries = [];
  for (const bundle of Array.isArray(bundles) ? bundles : []) {
    if (!allowed.has(bundle?.name)) continue;
    if (bundle.installed !== true || bundle.availability !== 'profile') continue;
    if (!isPortableSource(bundle.source)) continue;
    entries.push({
      name: bundle.name,
      source: bundle.source.trim(),
      version: typeof bundle.version === 'string' ? bundle.version : '',
      enabled: bundle.enabled === true,
    });
  }
  const text = canonicalManifest(entries);
  return { text, hash: hashManifest(text), bundles: JSON.parse(text).bundles };
}

export function parseRemoteManifest(text, allow, { allowAny = false } = {}) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) {
    return { ok: false, reason: 'plugin manifest is not a bounded UTF-8 string' };
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { ok: false, reason: 'plugin manifest is not valid JSON' }; }
  if (!parsed || parsed.v !== PLUGIN_MANIFEST_VERSION || !Array.isArray(parsed.bundles)) {
    return { ok: false, reason: 'plugin manifest must be { v: 1, bundles: [...] }' };
  }
  if (parsed.bundles.length > MAX_BUNDLES) return { ok: false, reason: 'plugin manifest has too many bundles' };
  const allowed = new Set(allow);
  const seen = new Set();
  const bundles = [];
  for (const raw of parsed.bundles) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'invalid plugin bundle entry' };
    const { name, source, enabled } = raw;
    const version = raw.version ?? '';
    if (!allowedBundleName(name) || (!allowAny && !allowed.has(name))) {
      return { ok: false, reason: `bundle ${String(name)} is not in this device's plugins.allow list` };
    }
    if (seen.has(name)) return { ok: false, reason: `bundle ${name} is listed twice` };
    if (!isPortableSource(source)) return { ok: false, reason: `bundle ${name} has a non-portable or invalid source` };
    if (typeof version !== 'string' || version.length > 128) return { ok: false, reason: `bundle ${name} has an invalid version` };
    if (typeof enabled !== 'boolean') return { ok: false, reason: `bundle ${name} needs a boolean enabled flag` };
    seen.add(name);
    bundles.push({ name, source: source.trim(), version, enabled });
  }
  const canonical = canonicalManifest(bundles);
  return { ok: true, text: canonical, hash: hashManifest(canonical), bundles: JSON.parse(canonical).bundles };
}

function decodeConflictSnapshot(snapshot) {
  if (!snapshot || snapshot.deleted === true || typeof snapshot.content_b64 !== 'string') return null;
  try { return Buffer.from(snapshot.content_b64, 'base64').toString('utf8'); } catch { return null; }
}

function newPluginState() {
  return { baselineHash: null, baselineRevision: 0, conflictId: 0, pending: null, retryAt: 0 };
}

export class PluginSyncEngine {
  constructor({
    pluginManager, client, allow, state, persist = () => {}, logger = console,
    intervalMs = 2000, mutationIdFactory = randomUUID, now = () => Date.now(),
    key = PLUGIN_SYNC_KEY, eventDriven = false, autoInstall = false,
  }) {
    if (!pluginManager) throw new Error('PluginSyncEngine needs the DSH pluginManager service');
    if (!client) throw new Error('PluginSyncEngine needs a SyncHub client');
    this.pluginManager = pluginManager;
    this.client = client;
    this.allow = [...new Set((Array.isArray(allow) ? allow : [])
      .filter(name => typeof name === 'string' && name.trim().length > 0).map(name => name.trim()))];
    this.autoInstall = autoInstall === true;
    if (this.allow.length === 0 && !this.autoInstall) throw new Error('PluginSyncEngine needs a non-empty plugins.allow list');
    this.state = state;
    if (!state.plugins || typeof state.plugins !== 'object') state.plugins = newPluginState();
    else state.plugins = { ...newPluginState(), ...state.plugins };
    this.persist = persist;
    this.logger = logger;
    this.intervalMs = Math.max(250, Number(intervalMs) || 2000);
    this.eventDriven = eventDriven === true;
    this.mutationIdFactory = mutationIdFactory;
    this.now = now;
    this.key = key;
    this.stopped = true;
    this.timer = null;
    this.inTick = false;
    this.warned = new Set();
  }

  logInfo(message) {
    try {
      if (typeof this.logger?.info === 'function') this.logger.info(`[synchub] ${message}`);
      else if (typeof this.logger?.log === 'function') this.logger.log(`[synchub] ${message}`);
    } catch { /* logging must never break sync */ }
  }

  logWarn(message) {
    try {
      if (typeof this.logger?.warn === 'function') this.logger.warn(`[synchub] ${message}`);
      else if (typeof this.logger?.log === 'function') this.logger.log(`[synchub] ${message}`);
    } catch { /* logging must never break sync */ }
  }

  warnOnce(key, message) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.logWarn(message);
  }

  /**
   * In auto-install mode the managed set must follow the live profile, not
   * only the list captured when the Host first composed this bundle. A plugin
   * installed later through DSH's plugin manager is a local inventory change
   * and should be published on the next reconciliation. Without auto-install
   * the explicit allowlist stays authoritative.
   */
  async refreshAllowlist() {
    if (!this.autoInstall) return;
    let listed;
    try { listed = await this.pluginManager.listBundles(); }
    catch (error) {
      this.logWarn(`could not refresh installed plugin allowlist: ${error?.message ?? String(error)}`);
      return;
    }
    const added = [];
    for (const bundle of Array.isArray(listed) ? listed : []) {
      if (!bundle || bundle.installed !== true || bundle.availability !== 'profile') continue;
      if (!allowedBundleName(bundle.name) || !isPortableSource(bundle.source)) continue;
      if (!this.allow.includes(bundle.name)) {
        this.allow.push(bundle.name);
        added.push(bundle.name);
      }
    }
    if (added.length > 0) {
      this.logInfo(`auto-discovered installed plugin bundle(s): ${added.sort().join(', ')}`);
    }
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    if (this.eventDriven) return;
    const loop = async () => {
      if (this.stopped) return;
      try {
        await this.tick();
      } catch (error) {
        this.state.plugins.retryAt = this.now() + Math.max(5000, Math.min(30000, this.intervalMs * 5));
        try { this.persist(); } catch { /* best effort */ }
        this.logWarn(`plugin sync tick failed: ${error?.message ?? String(error)}`);
      } finally {
        if (!this.stopped) {
          this.timer = setTimeout(loop, this.intervalMs);
          this.timer.unref?.();
        }
      }
    };
    this.timer = setTimeout(loop, 0);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async tick() {
    if (this.inTick) return;
    this.inTick = true;
    try {
      await this.reconcile();
    } finally {
      this.inTick = false;
    }
  }

  async snapshotLocal() {
    await this.refreshAllowlist();
    const listed = await this.pluginManager.listBundles({ names: [...this.allow] });
    const bundles = Array.isArray(listed) ? listed : [];
    for (const bundle of bundles) {
      if (this.allow.includes(bundle?.name) && bundle.installed === true && bundle.availability === 'profile'
        && !isPortableSource(bundle.source)) {
        this.warnOnce(`local:${bundle.name}`, `skipping local/non-portable plugin "${bundle.name}"; only registry or Git sources can sync`);
      }
    }
    return buildLocalManifest(bundles, this.allow);
  }

  parseRemote(snapshot) {
    if (!snapshot) return null;
    const parsed = parseRemoteManifest(snapshot.contentText, this.allow, { allowAny: this.autoInstall });
    if (!parsed.ok) {
      const key = `invalid:${snapshot.contentHash}:${parsed.reason}`;
      this.warnOnce(key, `ignoring invalid remote plugin manifest: ${parsed.reason}`);
      return { invalid: true, reason: parsed.reason };
    }
    // In auto-install mode the remote manifest may name plugins this device
    // has never installed. Accept them and extend the managed set so the
    // subsequent local snapshot/apply steps converge on the same list.
    if (this.autoInstall) {
      for (const bundle of parsed.bundles) {
        if (!this.allow.includes(bundle.name)) this.allow.push(bundle.name);
      }
    }
    return { ...parsed, revision: Number(snapshot.revision), contentHash: snapshot.contentHash };
  }

  async readRemote() {
    let snapshot;
    try {
      snapshot = await this.client.getItem(this.key);
    } catch (error) {
      if (error instanceof SyncHubError && (error.status === 404 || error.code === 'item_not_found')) return null;
      throw error;
    }
    if (!snapshot || snapshot.deleted) return null;
    return snapshot;
  }

  assertChange(result, label) {
    if (!result) throw new Error(`${label}: PluginManager returned no result`);
    if (result.error) {
      const detail = result.error.diagnostic ? `: ${result.error.diagnostic}` : '';
      throw new Error(`${label} failed (${result.error.code})${detail}`);
    }
    if (result.application === 'failed' || result.application === 'cancelled') {
      throw new Error(`${label} was ${result.application}${result.stage ? ` at ${result.stage}` : ''}`);
    }
    if (result.application === 'restart-required') {
      this.logInfo(`${label}: saved; DSH reports a restart is required (${result.restartReason ?? 'no-hmr'})`);
    }
  }

  async applyRemote(remote) {
    const manager = this.pluginManager;
    const desired = new Map(remote.bundles.map(bundle => [bundle.name, bundle]));
    await this.refreshAllowlist();
    const current = await manager.listBundles({ names: [...this.allow] });
    const managed = (Array.isArray(current) ? current : []).filter(bundle =>
      this.allow.includes(bundle?.name) && bundle.installed === true
      && bundle.availability === 'profile' && isPortableSource(bundle.source));

    for (const bundle of managed.sort((a, b) => a.name.localeCompare(b.name))) {
      if (desired.has(bundle.name)) continue;
      this.logInfo(`removing plugin bundle "${bundle.name}" to match the workspace snapshot`);
      const result = await manager.removeBundle(bundle.name);
      this.assertChange(result, `remove ${bundle.name}`);
    }

    for (const target of remote.bundles) {
      const listed = await manager.listBundles({ names: [target.name] });
      const bundle = Array.isArray(listed) ? listed[0] : undefined;
      const installedManaged = bundle?.installed === true && bundle.availability === 'profile'
        && isPortableSource(bundle.source);
      if (!installedManaged) {
        if (bundle?.availability === 'installation') {
          throw new Error(`bundle ${target.name} is provided by the DSH installation and cannot be replaced by SyncHub`);
        }
        this.logInfo(`installing plugin bundle "${target.name}" from ${target.source} (enabled=${target.enabled})`);
        const result = await manager.installBundle(target.source, { enabled: target.enabled });
        this.assertChange(result, `install ${target.name}`);
      } else {
        if (bundle.enabled !== target.enabled) {
          const result = await manager.setBundleEnabled(target.name, target.enabled);
          this.assertChange(result, `set enabled=${target.enabled} for ${target.name}`);
        }
        if (target.version && bundle.version !== target.version) {
          if (typeof manager.updateBundle !== 'function'
            || (bundle.update !== 'registry' && bundle.update !== 'git')) {
            throw new Error(`bundle ${target.name} is ${bundle.version ?? 'unknown'}, remote wants ${target.version}, but PluginManager marks it non-updatable`);
          }
          this.logInfo(`updating plugin bundle "${target.name}" ${bundle.version ?? '?'} -> ${target.version}`);
          const update = await manager.updateBundle(target.name, target.version,
            bundle.update === 'git' ? { spec: target.source } : {});
          this.assertChange(update?.result, `update ${target.name}`);
        }
      }
    }
  }

  async applyRemoteAndCommit(remote) {
    const state = this.state.plugins;
    try {
      await this.applyRemote(remote);
      const after = await this.snapshotLocal();
      if (after.hash !== remote.hash) {
        throw new Error(`local plugin profile did not converge to remote snapshot (local ${after.hash.slice(0, 19)}…, remote ${remote.hash.slice(0, 19)}…)`);
      }
      state.baselineHash = remote.hash;
      state.baselineRevision = remote.revision;
      state.conflictId = 0;
      state.pending = null;
      state.retryAt = 0;
      this.warned.clear();
      this.persist();
      this.logInfo(`applied remote plugin snapshot revision ${remote.revision} (${remote.bundles.length} bundle(s))`);
    } catch (error) {
      state.retryAt = this.now() + Math.max(30000, this.intervalMs * 5);
      this.persist();
      throw error;
    }
  }

  async pushManifest(local, baseRevision) {
    const state = this.state.plugins;
    const pending = state.pending;
    const reuse = pending && pending.hash === local.hash && Number(pending.baseRevision) === baseRevision;
    const mutationId = reuse ? pending.mutationId : this.mutationIdFactory();
    state.pending = { mutationId, hash: local.hash, baseRevision };
    this.persist();
    const result = await this.client.push({
      key: this.key, baseRevision, mutationId, payloadText: local.text,
    });
    if (result.conflict) {
      state.pending = null;
      state.conflictId = result.conflictId;
      this.persist();
      this.logWarn(`plugin snapshot conflict #${result.conflictId}: resolve it in the SyncHub console; open conflicts block automatic plugin changes`);
      // Routine version bumps are common. Try the conservative, key-aware
      // three-way merge immediately instead of making the user resolve a
      // safe inventory merge by hand. Ambiguous changes stay open.
      try {
        const detail = await this.client.getConflict(result.conflictId);
        if (detail?.status === 'open') await this.tryAutoResolveConflict(detail);
      } catch (error) {
        this.logWarn(`plugin conflict #${result.conflictId} auto-merge deferred: ${error?.message ?? String(error)}`);
      }
      return;
    }
    state.pending = null;
    state.baselineHash = local.hash;
    state.baselineRevision = Number(result.revision);
    state.conflictId = 0;
    state.retryAt = 0;
    this.warned.clear();
    this.persist();
    this.logInfo(`published plugin snapshot revision ${result.revision} (${local.bundles.length} bundle(s))`);
  }

  /**
   * Automatically resolve only unambiguous plugin-manifest conflicts:
   * independent bundle changes, version-only upgrades, and cases where one
   * side already supersedes the other. Anything else returns false and keeps
   * the server conflict open for manual resolution.
   */
  async tryAutoResolveConflict(detail) {
    const state = this.state.plugins;
    const conflictId = Number(detail?.id ?? state.conflictId);
    const remoteRevision = Number(detail?.remote_revision ?? detail?.remote?.revision ?? 0);
    if (!conflictId || !remoteRevision) return false;
    const merged = mergePluginManifests({
      baseText: decodeConflictSnapshot(detail.base),
      remoteText: decodeConflictSnapshot(detail.remote),
      candidateText: decodeConflictSnapshot(detail.candidate),
    });
    if (!merged.ok) {
      this.warnOnce(`auto-merge:${conflictId}:${merged.reason + ':' + remoteRevision}`,
        `plugin conflict #${conflictId} needs manual resolution: ${merged.reason}`);
      return false;
    }
    // Only resolve the snapshot we actually offered. If the local profile
    // drifted while the conflict was open, leave it for the next reconciliation
    // instead of publishing or applying a stale merge.
    const candidateHash = hashManifest(decodeConflictSnapshot(detail.candidate));
    if ((await this.snapshotLocal()).hash !== candidateHash) {
      this.warnOnce(`auto-merge:${conflictId}:local-drift:${candidateHash}`,
        `plugin conflict #${conflictId} kept open: local plugin inventory changed after the candidate was captured`);
      return false;
    }
    const checked = parseRemoteManifest(merged.text, this.allow, { allowAny: this.autoInstall });
    if (!checked.ok) {
      this.warnOnce(`auto-merge:${conflictId}:invalid:${checked.reason}`,
        `plugin conflict #${conflictId} needs manual resolution: merged manifest rejected (${checked.reason})`);
      return false;
    }
    const result = await this.client.push({
      key: this.key, baseRevision: remoteRevision,
      mutationId: this.mutationIdFactory(), payloadText: checked.text,
      resolvesConflictId: conflictId,
    });
    if (result.conflict) {
      state.pending = null;
      state.conflictId = result.conflictId;
      this.persist();
      this.logWarn(`plugin auto-merge raced another change; conflict #${result.conflictId} remains open for the next reconciliation`);
      return true;
    }
    state.pending = null;
    state.conflictId = 0;
    state.retryAt = 0;
    this.warned.clear();
    const local = await this.snapshotLocal();
    if (local.hash === checked.hash) {
      state.baselineHash = checked.hash;
      state.baselineRevision = Number(result.revision);
      this.persist();
      this.logInfo(`auto-merged plugin conflict #${conflictId} as revision ${result.revision}: ${merged.summary}`);
      return true;
    }
    // The merged manifest includes remote-only plugin changes this device has
    // not installed yet. Publish the merged inventory first, then converge the
    // local profile through the normal applyRemoteAndCommit path (which also
    // retries safely if an install/update fails).
    state.baselineHash = null;
    state.baselineRevision = 0;
    this.persist();
    this.logInfo(`auto-merged plugin conflict #${conflictId} as revision ${result.revision}; applying merged inventory locally: ${merged.summary}`);
    await this.applyRemoteAndCommit({
      ...checked, revision: Number(result.revision), contentHash: result.contentHash ?? hashManifest(checked.text),
    });
    return true;
  }

  async reconcile() {
    const state = this.state.plugins;
    if (state.retryAt && this.now() < Number(state.retryAt)) return;

    const snapshot = await this.readRemote();
    const remote = this.parseRemote(snapshot);
    if (remote?.invalid) return;

    if (state.conflictId) {
      let detail;
      try {
        detail = await this.client.getConflict(state.conflictId);
      } catch (error) {
        if (error instanceof SyncHubError && (error.status === 404 || error.code === 'conflict_not_found')) {
          state.conflictId = 0;
          this.persist();
        } else {
          throw error;
        }
      }
      if (detail?.status === 'open') {
        await this.tryAutoResolveConflict(detail);
        return;
      }
      if (detail?.status === 'resolved' || detail?.status === 'superseded') {
        const fresh = this.parseRemote(await this.readRemote());
        if (!fresh || fresh.invalid) {
          if (!fresh) { state.conflictId = 0; this.persist(); return; }
          return;
        }
        await this.applyRemoteAndCommit(fresh);
        return;
      }
    }

    const local = await this.snapshotLocal();
    if (!remote) {
      const hadState = state.baselineHash !== null || state.baselineRevision !== 0
        || state.conflictId !== 0 || state.pending !== null;
      state.baselineHash = null;
      state.baselineRevision = 0;
      state.conflictId = 0;
      state.pending = null;
      if (local.bundles.length === 0) {
        if (hadState) this.persist();
        return;
      }
      await this.pushManifest(local, 0);
      return;
    }

    if (typeof state.baselineHash !== 'string') {
      await this.applyRemoteAndCommit(remote);
      return;
    }
    if (local.hash === remote.hash) {
      const already = state.baselineHash === remote.hash && state.baselineRevision === remote.revision
        && state.conflictId === 0 && state.pending === null && state.retryAt === 0;
      if (already) return;
      state.baselineHash = remote.hash;
      state.baselineRevision = remote.revision;
      state.conflictId = 0;
      state.pending = null;
      state.retryAt = 0;
      this.persist();
      return;
    }
    const localChanged = local.hash !== state.baselineHash;
    const remoteChanged = remote.hash !== state.baselineHash;
    if (!localChanged && remoteChanged) {
      await this.applyRemoteAndCommit(remote);
      return;
    }
    if (localChanged && !remoteChanged) {
      await this.pushManifest(local, remote.revision);
      return;
    }
    if (localChanged && remoteChanged) {
      await this.pushManifest(local, Number(state.baselineRevision) || 0);
      return;
    }
    // Baseline mismatch without a local or remote change is not expected; re-attach to remote.
    state.baselineHash = null;
    state.baselineRevision = 0;
    this.persist();
    await this.applyRemoteAndCommit(remote);
  }
}
