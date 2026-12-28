// Per-item sync engine for allowlisted user resources whose unit is one
// SyncHub item per name (one skill = synchub/skills/<name>, one MCP definition
// = synchub/mcp/<name>). Each name has its own CAS baseline and conflict, so
// edits to different skills/MCP servers merge automatically by construction.
import { createHash, randomUUID } from 'node:crypto';

import { SyncHubError } from './client.mjs';

export function hashItemText(text) {
  return `sha256:${createHash('sha256').update(String(text), 'utf8').digest('hex')}`;
}

export function decodeConflictText(snapshot) {
  if (!snapshot || snapshot.deleted === true || typeof snapshot.content_b64 !== 'string') return null;
  try { return Buffer.from(snapshot.content_b64, 'base64').toString('utf8'); } catch { return null; }
}

function emptyEntry() {
  return { baselineHash: null, baselineRevision: 0, conflictId: 0 };
}

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export class ItemSyncEngine {
  constructor({
    client, items, state, stateField, keyPrefix, category = 'other', label = '条目',
    readLocal, applyLocal, validateRemote, mergeConflict = null, persist = () => {},
    logger = console, syncLog = null, mutationIdFactory = randomUUID,
  }) {
    if (!client) throw new Error('ItemSyncEngine needs a client');
    if (!plainObject(state)) throw new Error('ItemSyncEngine needs a state object');
    if (!stateField || !keyPrefix) throw new Error('ItemSyncEngine needs stateField and keyPrefix');
    if (typeof readLocal !== 'function' || typeof applyLocal !== 'function' || typeof validateRemote !== 'function') {
      throw new Error('ItemSyncEngine needs readLocal/applyLocal/validateRemote callbacks');
    }
    this.client = client;
    this.items = [...new Set(items || [])];
    this.state = state;
    this.stateField = stateField;
    this.keyPrefix = keyPrefix;
    this.category = category;
    this.label = label;
    this.readLocal = readLocal;
    this.applyLocal = applyLocal;
    this.validateRemote = validateRemote;
    this.mergeConflict = mergeConflict;
    this.persist = persist;
    this.logger = logger;
    this.syncLog = syncLog;
    this.mutationIdFactory = mutationIdFactory;
    this.stopped = true;
    this.inTick = false;
    this.warned = new Set();
    if (!plainObject(state[stateField])) state[stateField] = { items: {} };
    if (!plainObject(state[stateField].items)) state[stateField].items = {};
  }

  keyFor(name) { return `${this.keyPrefix}${name}`; }

  logInfo(message) {
    try { if (typeof this.logger?.info === 'function') this.logger.info(`[synchub] ${message}`); else this.logger?.log?.(`[synchub] ${message}`); } catch { /* ignore */ }
  }

  logWarn(message) {
    try { if (typeof this.logger?.warn === 'function') this.logger.warn(`[synchub] ${message}`); else this.logger?.log?.(`[synchub] ${message}`); } catch { /* ignore */ }
  }

  warnOnce(key, message) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.logWarn(message);
  }

  start() { this.stopped = false; }
  stop() { this.stopped = true; }

  entryFor(name) {
    const items = this.state[this.stateField].items;
    if (!plainObject(items[name])) items[name] = emptyEntry();
    return items[name];
  }

  async fetchRemote(name) {
    const key = this.keyFor(name);
    let snap;
    try { snap = await this.client.getItem(key); }
    catch (error) {
      if (error instanceof SyncHubError && (error.status === 404 || error.code === 'item_not_found')) return { remote: null, revision: 0 };
      throw error;
    }
    if (!snap) return { remote: null, revision: 0 };
    const revision = Number(snap.revision) || 0;
    if (snap.deleted) return { remote: null, revision };
    if (typeof snap.contentText !== 'string') throw new Error(`remote item "${key}" has no text content`);
    this.validateRemote(snap.contentText);
    return { remote: { text: snap.contentText, hash: hashItemText(snap.contentText), revision }, revision };
  }

  saveEntry(entry, name) {
    entry.conflictId = Number(entry.conflictId) || 0;
    entry.baselineRevision = Number(entry.baselineRevision) || 0;
    entry.baselineHash = typeof entry.baselineHash === 'string' ? entry.baselineHash : null;
    this.state[this.stateField].items[name] = entry;
    this.persist();
  }

  async applyRemote(name, entry, remote, revision) {
    if (remote) await this.applyLocal(name, remote.text);
    else await this.applyLocal(name, null);
    entry.baselineHash = remote ? remote.hash : null;
    entry.baselineRevision = revision;
    entry.conflictId = 0;
    this.saveEntry(entry, name);
    this.syncLog?.record({
      type: 'receive', category: this.category, action: `${this.label}${remote ? '更新' : '删除'}`,
      key: this.keyFor(name), status: 'success', message: `r${revision}`, count: true,
    });
  }

  async pushItem(name, entry, { text = null, deleted = false, baseRevision = 0, resolvesConflictId = 0 }) {
    const key = this.keyFor(name);
    const result = await this.client.push({
      key, baseRevision, mutationId: this.mutationIdFactory(), ...(deleted ? { deleted: true } : { payloadText: text }),
      ...(resolvesConflictId ? { resolvesConflictId } : {}),
    });
    if (result.conflict) {
      entry.conflictId = Number(result.conflictId);
      this.saveEntry(entry, name);
      this.logWarn(`${this.label} "${name}" conflict #${entry.conflictId}; trying safe merge`);
      await this.tryAutoResolve(name, entry, result.conflictId);
      return;
    }
    entry.baselineHash = deleted ? null : hashItemText(text);
    entry.baselineRevision = Number(result.revision);
    entry.conflictId = 0;
    this.saveEntry(entry, name);
    this.logInfo(`${deleted ? 'deleted' : 'published'} ${this.label} "${name}" at revision ${result.revision}`);
    this.syncLog?.record({
      type: 'send', category: this.category, action: `${this.label}${deleted ? '删除' : '更新'}`,
      key: this.keyFor(name), status: 'success', message: `r${result.revision}`, count: true,
    });
  }

  async tryAutoResolve(name, entry, conflictId) {
    if (typeof this.mergeConflict !== 'function') return false;
    let detail;
    try { detail = await this.client.getConflict(conflictId); }
    catch (error) {
      if (error instanceof SyncHubError && (error.status === 404 || error.code === 'conflict_not_found')) {
        entry.conflictId = 0; this.saveEntry(entry, name); return false;
      }
      throw error;
    }
    if (!detail || detail.status !== 'open') return false;
    const baseText = decodeConflictText(detail.base);
    const remoteText = decodeConflictText(detail.remote);
    const candidateText = decodeConflictText(detail.candidate);
    if (!candidateText) return false;
    const local = await this.readLocal(name);
    if (!local || hashItemText(local.text) !== hashItemText(candidateText)) {
      this.warnOnce(`drift:${name}:${conflictId}:${entry.baselineHash}`,
        `${this.label} "${name}" conflict #${conflictId} kept open: local content changed after the candidate was captured`);
      return false;
    }
    let merged;
    try { merged = await this.mergeConflict({ name, baseText, remoteText, candidateText, detail }); }
    catch (error) {
      this.warnOnce(`merge-error:${name}:${conflictId}:${error?.message}`,
        `${this.label} "${name}" conflict #${conflictId} needs manual resolution: ${error?.message ?? String(error)}`);
      return false;
    }
    if (typeof merged !== 'string') {
      this.warnOnce(`manual:${name}:${conflictId}:${entry.baselineHash}`,
        `${this.label} "${name}" conflict #${conflictId} needs manual resolution`);
      return false;
    }
    try { this.validateRemote(merged); }
    catch (error) {
      this.warnOnce(`merged-invalid:${name}:${conflictId}:${error?.message}`,
        `${this.label} "${name}" conflict #${conflictId} needs manual resolution: merged result is invalid (${error?.message ?? String(error)})`);
      return false;
    }
    if (hashItemText(merged) === hashItemText(candidateText)) {
      // Merge equals what we already have locally; just publish it against
      // the current remote revision and close the conflict atomically.
      const result = await this.client.push({
        key: this.keyFor(name), baseRevision: Number(detail.remote_revision) || 0,
        mutationId: this.mutationIdFactory(), payloadText: merged, resolvesConflictId: conflictId,
      });
      if (result.conflict) {
        entry.conflictId = Number(result.conflictId); this.saveEntry(entry, name);
        return true;
      }
      entry.baselineHash = hashItemText(merged);
      entry.baselineRevision = Number(result.revision);
      entry.conflictId = 0;
      this.saveEntry(entry, name);
      this.logInfo(`auto-merged ${this.label} "${name}" conflict #${conflictId} at revision ${result.revision}`);
      return true;
    }
    // Merge includes remote-only changes. Publish the merged snapshot first;
    // then write the same content locally. If the local write fails, the old
    // conflict id stays recorded and the next tick adopts the resolved remote.
    const result = await this.client.push({
      key: this.keyFor(name), baseRevision: Number(detail.remote_revision) || 0,
      mutationId: this.mutationIdFactory(), payloadText: merged, resolvesConflictId: conflictId,
    });
    if (result.conflict) {
      entry.conflictId = Number(result.conflictId); this.saveEntry(entry, name);
      return true;
    }
    if (hashItemText(merged) !== hashItemText(candidateText)) {
      await this.applyLocal(name, merged);
    }
    entry.baselineHash = hashItemText(merged);
    entry.baselineRevision = Number(result.revision);
    entry.conflictId = 0;
    this.saveEntry(entry, name);
    this.logInfo(`auto-merged ${this.label} "${name}" conflict #${conflictId} at revision ${result.revision}`);
    return true;
  }

  async reconcile(name) {
    if (this.stopped) return;
    const entry = this.entryFor(name);
    let remoteSnap = null;
    if (entry.conflictId) {
      let detail;
      try { detail = await this.client.getConflict(entry.conflictId); }
      catch (error) {
        if (error instanceof SyncHubError && (error.status === 404 || error.code === 'conflict_not_found')) {
          entry.conflictId = 0; this.saveEntry(entry, name);
        } else throw error;
      }
      if (detail) {
        if (detail.status === 'open') {
          await this.tryAutoResolve(name, entry, entry.conflictId);
          return;
        }
        if (detail.status === 'resolved' || detail.status === 'superseded') {
          const { remote, revision } = await this.fetchRemote(name);
          await this.applyRemote(name, entry, remote, revision);
          this.logInfo(`${this.label} "${name}" conflict #${entry.conflictId || detail.id} resolved; adopted remote revision ${revision}`);
          return;
        }
      }
    }
    const local = await this.readLocal(name);
    if (local && typeof local.text !== 'string') throw new Error(`local ${this.label} "${name}" returned no text`);
    if (local) this.validateRemote(local.text);
    const localHash = local ? hashItemText(local.text) : null;
    remoteSnap = await this.fetchRemote(name);
    let { remote } = remoteSnap;
    const remoteRevision = remoteSnap.revision;
    if (remote && local && localHash === remote.hash) {
      entry.baselineHash = localHash;
      entry.baselineRevision = remoteRevision;
      entry.conflictId = 0;
      this.saveEntry(entry, name);
      return;
    }
    const hadBaseline = entry.baselineHash !== null || entry.baselineRevision > 0;
    if (!hadBaseline) {
      if (remote && !local) { await this.applyRemote(name, entry, remote, remoteRevision); return; }
      if (!remote && !local) return;
      if (local && !remote) { await this.pushItem(name, entry, { text: local.text, baseRevision: 0 }); return; }
      // Both independently created with different content: let the server
      // create a conflict; only a safe three-way merge may resolve it.
      await this.pushItem(name, entry, { text: local.text, baseRevision: 0 });
      return;
    }
    const localChanged = localHash !== entry.baselineHash;
    const remoteChanged = (remote ? remote.hash : null) !== entry.baselineHash;
    if (!localChanged && !remoteChanged) return;
    if (!localChanged && remoteChanged) { await this.applyRemote(name, entry, remote, remoteRevision); return; }
    if (localChanged && !remoteChanged) {
      if (!local) {
        const baseRevision = Number(entry.baselineRevision) || remoteRevision;
        await this.pushItem(name, entry, { deleted: true, baseRevision });
      } else {
        await this.pushItem(name, entry, { text: local.text, baseRevision: Number(entry.baselineRevision) || remoteRevision });
      }
      return;
    }
    // Both changed. Bump against the base revision so the server records a
    // conflict carrying base/remote/candidate; a key-aware merge may resolve it.
    if (!local) {
      await this.pushItem(name, entry, { deleted: true, baseRevision: Number(entry.baselineRevision) || remoteRevision });
    } else {
      await this.pushItem(name, entry, { text: local.text, baseRevision: Number(entry.baselineRevision) || remoteRevision });
    }
  }

  async tick() {
    if (this.inTick || this.stopped) return;
    this.inTick = true;
    try {
      for (const name of this.items) {
        if (this.stopped) break;
        try { await this.reconcile(name); }
        catch (error) {
          if (error?.code === 'item_skip') {
            this.warnOnce(`skip:${name}:${error.message}`, `${this.label} "${name}" skipped: ${error.message}`);
            continue;
          }
          this.logWarn(`${this.label} "${name}" reconcile failed: ${error?.message ?? String(error)}`);
          this.syncLog?.record({
            type: 'error', category: this.category, action: `${this.label}同步失败`, key: this.keyFor(name),
            status: 'error', message: error?.message ?? String(error),
          });
        }
      }
    } finally { this.inTick = false; }
  }
}
