// DSH-side reconciliation engine. The server is a generic opaque-item CAS
// store; everything here is DSH-specific policy: which entries to sync, how
// raw overrides are represented, three-way merge, and how to apply through
// ConfigEditor.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { SyncHubError } from './client.mjs';
import {
  decodeState,
  encodeState,
  hashText,
  isPlainObject,
  mergeEntryStates,
  normalizeJson,
} from './payload.mjs';

export const PLUGIN_ENTRY_ID = 'synchub-dsh';

function cleanIdentity(identity) {
  return {
    serverUrl: String(identity.serverUrl ?? '').replace(/\/+$/, ''),
    workspace: String(identity.workspace ?? ''),
    profile: String(identity.profile ?? ''),
  };
}

function newState(identity) {
  return { version: 1, ...cleanIdentity(identity), cursor: 0, entries: {}, deferred: {} };
}

// State is one small JSON document per profile under
// $DSH_HOME/state/synchub/. It holds the last synced raw payload (the merge
// base) so a restart does not lose the ability to do a three-way merge.
export class StateStore {
  constructor({ filePath, identity }) {
    if (!filePath) throw new Error('state filePath is required');
    this.filePath = filePath;
    this.identity = cleanIdentity(identity);
  }

  load() {
    if (!fs.existsSync(this.filePath)) return newState(this.identity);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      throw new Error(`cannot read SyncHub state ${this.filePath}: ${error.message}`);
    }
    const savedIdentity = cleanIdentity(parsed ?? {});
    if (parsed?.version !== 1
      || savedIdentity.serverUrl !== this.identity.serverUrl
      || savedIdentity.workspace !== this.identity.workspace
      || savedIdentity.profile !== this.identity.profile) {
      // Changing server/workspace/profile starts a fresh local sync identity.
      // The old state file is overwritten on the next save.
      return newState(this.identity);
    }
    return {
      ...newState(this.identity),
      ...parsed,
      version: 1,
      ...this.identity,
      cursor: Number.isFinite(Number(parsed.cursor)) ? Number(parsed.cursor) : 0,
      entries: isPlainObject(parsed.entries) ? parsed.entries : {},
      deferred: isPlainObject(parsed.deferred) ? parsed.deferred : {},
    };
  }

  save(state) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
}

// Read the raw profile override for one entry. DSH's ConfigEditor writes a
// complete config override, not a field-level diff. No override is represented
// as { present: false }.
export function readLocalEntryState(info) {
  const override = info?.override;
  if (!override || !isPlainObject(override)) return { present: false };
  if (Object.keys(override).length === 0) return { present: false };
  const config = normalizeJson(override);
  if (!isPlainObject(config) || Object.keys(config).length === 0) return { present: false };
  return { present: true, config };
}

export class SyncEngine {
  constructor({
    client,
    editor,
    entries,
    stateStore,
    state,
    selfEntryId = PLUGIN_ENTRY_ID,
    logger = console,
    intervalMs = 2000,
    mutationIdFactory = randomUUID,
    eventDriven = false,
    syncLog = null,
  }) {
    if (!client || !editor) throw new Error('SyncEngine needs client and editor');
    if (!Array.isArray(entries)) throw new Error('entries must be an array');
    this.client = client;
    this.editor = editor;
    this.entries = [...new Set(entries.filter(entry => typeof entry === 'string' && entry.length > 0))]
      .filter(entry => entry !== selfEntryId);
    this.selfEntryId = selfEntryId;
    this.stateStore = stateStore;
    this.state = state ?? stateStore.load();
    this.logger = logger;
    this.intervalMs = Math.max(250, Number(intervalMs) || 2000);
    this.eventDriven = eventDriven === true;
    this.mutationIdFactory = mutationIdFactory;
    this.syncLog = syncLog;
    this.stopped = true;
    this.timer = null;
    this.inTick = false;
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

  errorText(error) {
    const status = error instanceof SyncHubError && error.status ? ` (HTTP ${error.status})` : '';
    return `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}${status}`;
  }

  save() {
    this.stateStore.save(this.state);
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
        this.logWarn(`sync tick failed: ${this.errorText(error)}`);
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

  // Serialize tick invocations if a caller invokes them manually or a slow
  // timer callback overlaps a stopped/restarted lifetime.
  async tick() {
    if (this.inTick) return;
    this.inTick = true;
    try {
      await this.retryDeferred();
      await this.pullRemoteChanges();
      for (const entryId of this.entries) {
        try {
          await this.reconcileLocal(entryId);
        } catch (error) {
          this.logWarn(`local reconcile failed for "${entryId}": ${this.errorText(error)}`);
          this.syncLog?.record({
            type: 'error', category: 'config', action: '配置同步失败', key: entryId,
            status: 'error', message: this.errorText(error),
          });
        }
      }
    } finally {
      this.inTick = false;
    }
  }

  entryInfo(entryId) {
    return this.editor.configuration().find(item => item?.entry?.options?.id === entryId) ?? null;
  }

  readLocal(entryId) {
    const info = this.entryInfo(entryId);
    if (!info) return null;
    return readLocalEntryState(info);
  }

  payloadOf(localState) {
    const text = encodeState(localState);
    return { text, hash: hashText(text) };
  }

  decodeRemote(snapshot) {
    if (!snapshot) throw new Error('remote snapshot is missing');
    if (snapshot.deleted) {
      throw new Error(`remote item "${snapshot.key}" is a tombstone; the DSH adapter only uses present:false payloads`);
    }
    const state = decodeState(snapshot.contentText);
    // Canonicalize before using it as a base: a different client may have
    // serialized the same JSON with different whitespace or key order.
    const text = encodeState(state);
    return { state, text, hash: hashText(text), revision: snapshot.revision };
  }

  async applyToLocal(entryId, targetState) {
    const info = this.entryInfo(entryId);
    if (!info) throw new Error(`entry "${entryId}" is not available in this profile`);
    if (targetState.present) {
      const config = normalizeJson(targetState.config);
      await this.editor.edit(info.entry, () => structuredClone(config));
    } else {
      // Returning the inherited raw config makes ConfigEditor remove the
      // profile override rather than writing a copy of the defaults.
      await this.editor.edit(info.entry, (_current, inherited) => inherited);
    }
  }

  setAccepted(entryId, entryState, payloadText, payloadHash, revision) {
    entryState.serverRevision = revision;
    entryState.basePayload = payloadText;
    entryState.baseHash = payloadHash;
    entryState.conflict = null;
    this.state.entries[entryId] = entryState;
    this.save();
  }

  newEntryState() {
    return { serverRevision: 0, basePayload: null, baseHash: null, conflict: null };
  }

  async pushWithRetry(args) {
    try {
      return await this.client.push(args);
    } catch (error) {
      const retryable = error instanceof SyncHubError
        && (error.code === 'network_error' || error.status >= 500);
      if (!retryable) throw error;
      await delay(250);
      // Same mutation_id and payload: if the first response was lost after the
      // server committed, this is an idempotent replay.
      return await this.client.push(args);
    }
  }

  async recordConflict(entryId, entryState, localPayload, remoteRevision) {
    if (entryState?.conflict
      && entryState.conflict.localHash === localPayload.hash
      && entryState.conflict.remoteRevision === remoteRevision) {
      return;
    }
    const baseRevision = entryState?.serverRevision ?? 0;
    const mutationId = this.mutationIdFactory();
    const result = await this.pushWithRetry({
      key: entryId, baseRevision, mutationId, payloadText: localPayload.text,
    });
    if (result.conflict) {
      const conflict = {
        id: result.conflictId,
        remoteRevision: result.current?.revision ?? remoteRevision,
        localHash: localPayload.hash,
      };
      if (entryState) entryState.conflict = conflict;
      else this.state.entries[entryId] = { ...this.newEntryState(), conflict };
      this.save();
      this.logWarn(`conflict on "${entryId}" (server conflict #${conflict.id}); local override preserved, server state left untouched. Resolve manually; see README.`);
      return;
    }
    // A concurrent writer disappeared between reads, so this push was accepted.
    this.setAccepted(entryId, entryState ?? this.newEntryState(), localPayload.text, localPayload.hash, result.revision);
  }

  async handleRemoteChange(entryId) {
    const snapshot = await this.client.getItem(entryId);
    if (!snapshot) return;
    const existing = this.state.entries[entryId];
    if (existing && snapshot.revision <= existing.serverRevision) return;
    this.syncLog?.record({
      type: 'receive', category: 'config', action: '配置修改', key: entryId,
      status: 'success', message: `r${snapshot.revision}`, count: true,
    });

    const local = this.readLocal(entryId);
    if (local === null) throw new Error(`allowed entry "${entryId}" is not available in this profile`);
    const localPayload = this.payloadOf(local);
    const remote = this.decodeRemote(snapshot);

    if (!existing) {
      if (localPayload.hash === remote.hash) {
        this.setAccepted(entryId, this.newEntryState(), remote.text, remote.hash, remote.revision);
        return;
      }
      if (!local.present) {
        await this.applyToLocal(entryId, remote.state);
        this.setAccepted(entryId, this.newEntryState(), remote.text, remote.hash, remote.revision);
        this.logInfo(`adopted remote override for "${entryId}" at revision ${remote.revision}`);
        return;
      }
      // Both sides have an override and we have no common base. Keep both as a
      // server conflict; never guess which one is newer.
      await this.recordConflict(entryId, null, localPayload, remote.revision);
      return;
    }

    const localClean = existing.basePayload !== null && localPayload.hash === existing.baseHash;
    if (localClean) {
      if (localPayload.hash !== remote.hash) {
        await this.applyToLocal(entryId, remote.state);
        this.logInfo(`applied remote override for "${entryId}" at revision ${remote.revision}`);
      }
      this.setAccepted(entryId, existing, remote.text, remote.hash, remote.revision);
      return;
    }
    if (localPayload.hash === remote.hash) {
      this.setAccepted(entryId, existing, remote.text, remote.hash, remote.revision);
      return;
    }
    if (existing.basePayload === null) {
      await this.recordConflict(entryId, existing, localPayload, remote.revision);
      return;
    }

    const baseState = decodeState(existing.basePayload);
    const merged = mergeEntryStates(baseState, local, remote.state);
    if (!merged.ok) {
      await this.recordConflict(entryId, existing, localPayload, remote.revision);
      return;
    }
    const mergedPayload = this.payloadOf(merged.state);
    if (mergedPayload.hash !== localPayload.hash) {
      await this.applyToLocal(entryId, merged.state);
    }
    const result = await this.pushWithRetry({
      key: entryId, baseRevision: remote.revision, mutationId: this.mutationIdFactory(),
      payloadText: mergedPayload.text, resolvesConflictId: existing.conflict?.id ?? 0,
    });
    if (result.conflict) {
      existing.conflict = {
        id: result.conflictId,
        remoteRevision: result.current?.revision ?? remote.revision,
        localHash: mergedPayload.hash,
      };
      this.save();
      return;
    }
    this.setAccepted(entryId, existing, mergedPayload.text, mergedPayload.hash, result.revision);
    this.logInfo(`merged non-overlapping remote/local changes for "${entryId}" at revision ${result.revision}`);
  }

  async pullRemoteChanges() {
    let pages = 0;
    let resynced = false;
    while (true) {
      let page;
      try {
        page = await this.client.pull(this.state.cursor, 200);
      } catch (error) {
        if (error?.code === 'cursor_expired' && !resynced && typeof this.client.snapshot === 'function') {
          this.logWarn('change cursor expired; resyncing the allowlist from a full snapshot');
          await this.resyncFromSnapshot();
          resynced = true;
          continue;
        }
        throw error;
      }
      for (const change of page.changes) {
        if (this.entries.includes(change.key)) {
          try {
            await this.handleRemoteChange(change.key);
            if (this.state.deferred[change.key]) {
              delete this.state.deferred[change.key];
            }
          } catch (error) {
            // Do not let one unavailable entry block the rest of the workspace.
            // Retry the current state of that key on subsequent ticks.
            this.state.deferred[change.key] = {
              revision: change.revision,
              message: this.errorText(error),
            };
            this.logWarn(`could not apply remote change for "${change.key}": ${this.errorText(error)}`);
            this.syncLog?.record({
              type: 'error', category: 'config', action: '配置应用失败', key: change.key,
              status: 'error', message: this.errorText(error),
            });
          }
        }
        if (change.seq > this.state.cursor) {
          this.state.cursor = change.seq;
          this.save();
        }
      }
      if (page.changes.length === 0 && page.cursor > this.state.cursor) {
        // An empty page still advances over a watermark (e.g. first pull).
        this.state.cursor = page.cursor;
        this.save();
      }
      if (!page.hasMore) break;
      pages += 1;
      if (pages > 10000) throw new Error('change feed pagination did not terminate');
    }
  }

  async resyncFromSnapshot() {
    let afterId = 0;
    let cursor;
    let pages = 0;
    const allowlisted = new Set(this.entries);
    const present = new Set();
    while (true) {
      const page = await this.client.snapshot({ afterId, limit: 200, cursor });
      cursor = page.cursor;
      for (const raw of page.items) {
        if (allowlisted.has(raw?.key)) present.add(raw.key);
      }
      if (!page.hasMore) break;
      afterId = page.nextAfterId;
      pages += 1;
      if (pages > 10000) throw new Error('snapshot resync pagination did not terminate');
    }
    if (Number.isFinite(Number(cursor))) this.state.cursor = Number(cursor);
    this.save();
    for (const entryId of present) {
      try {
        await this.handleRemoteChange(entryId);
        delete this.state.deferred[entryId];
      } catch (error) {
        this.state.deferred[entryId] = { revision: 0, message: this.errorText(error) };
        this.logWarn(`could not apply snapshot entry "${entryId}": ${this.errorText(error)}`);
      }
    }
    this.save();
  }

  async retryDeferred() {
    for (const entryId of Object.keys(this.state.deferred)) {
      if (!this.entries.includes(entryId)) {
        delete this.state.deferred[entryId];
        this.save();
        continue;
      }
      try {
        await this.handleRemoteChange(entryId);
        delete this.state.deferred[entryId];
        this.save();
      } catch (error) {
        const message = this.errorText(error);
        if (this.state.deferred[entryId]?.message !== message) {
          this.state.deferred[entryId] = { ...this.state.deferred[entryId], message };
          this.save();
          this.logWarn(`retry deferred entry "${entryId}" still failing: ${message}`);
        }
      }
    }
  }

  // A conflict recorded by this client may be resolved from the admin console
  // (or another client) while the DSH process is running. Re-check it instead
  // of treating the local conflict marker as a permanent stop. An explicit
  // "resolved" decision is authoritative for this entry: adopt the server's
  // current content. A "superseded" conflict means unrelated state moved on,
  // so drop the marker and let the normal push/merge path try again.
  async reconcileServerResolvedConflict(entryId, existing) {
    let detail;
    try {
      detail = await this.client.getConflict(existing.conflict.id);
    } catch (error) {
      if (error instanceof SyncHubError && error.status === 404) {
        existing.conflict = null;
        this.save();
        return;
      }
      throw error;
    }
    if (detail?.status === 'open') return;
    if (detail?.status === 'superseded') {
      existing.conflict = null;
      this.save();
      return;
    }
    if (detail?.status === 'resolved') {
      const snapshot = await this.client.getItem(entryId);
      if (!snapshot) throw new Error(`resolved conflict points at missing item "${entryId}"`);
      const remote = this.decodeRemote(snapshot);
      const local = this.readLocal(entryId);
      if (local === null) throw new Error(`allowed entry "${entryId}" is not available in this profile`);
      if (this.payloadOf(local).hash !== remote.hash) {
        await this.applyToLocal(entryId, remote.state);
      }
      this.setAccepted(entryId, existing, remote.text, remote.hash, remote.revision);
      this.logInfo(`adopted resolved server state for "${entryId}" at revision ${remote.revision}`);
      return;
    }
    this.logWarn(`conflict #${existing.conflict.id} for "${entryId}" has unknown status; leaving local state untouched`);
  }

  async reconcileLocal(entryId) {
    const local = this.readLocal(entryId);
    if (local === null) return;
    const payload = this.payloadOf(local);
    const existing = this.state.entries[entryId];

    if (!existing) {
      // No local override and no remote state: nothing to seed.
      if (!local.present) return;
      const result = await this.pushWithRetry({
        key: entryId, baseRevision: 0, mutationId: this.mutationIdFactory(), payloadText: payload.text,
      });
      if (!result.conflict) {
        this.setAccepted(entryId, this.newEntryState(), payload.text, payload.hash, result.revision);
        this.logInfo(`published local override for "${entryId}" as revision ${result.revision}`);
        return;
      }
      // Another device already created this item before our first sync. If it
      // has exactly our payload, adopt it; otherwise preserve both as conflict.
      if (result.current && !result.current.deleted) {
        const remote = this.decodeRemote(result.current);
        if (remote.hash === payload.hash) {
          this.setAccepted(entryId, this.newEntryState(), remote.text, remote.hash, remote.revision);
          return;
        }
      }
      this.state.entries[entryId] = {
        ...this.newEntryState(),
        conflict: { id: result.conflictId, remoteRevision: result.current?.revision ?? 0, localHash: payload.hash },
      };
      this.save();
      this.logWarn(`conflict on "${entryId}" (server conflict #${result.conflictId}); local override preserved.`);
      return;
    }

    // An unresolved conflict is a stop state for this entry. We never overwrite
    // either side automatically after a real same-field conflict. However the
    // conflict may have been resolved elsewhere (for example in the admin UI);
    // re-check the server so the local process can converge.
    if (existing.conflict) {
      await this.reconcileServerResolvedConflict(entryId, existing);
      return;
    }
    if (existing.basePayload !== null && payload.hash === existing.baseHash) return;
    if (!local.present && existing.basePayload === null) return;

    const result = await this.pushWithRetry({
      key: entryId, baseRevision: existing.serverRevision, mutationId: this.mutationIdFactory(), payloadText: payload.text,
    });
    if (!result.conflict) {
      this.setAccepted(entryId, existing, payload.text, payload.hash, result.revision);
      this.logInfo(`published local override for "${entryId}" as revision ${result.revision}`);
      return;
    }

    if (result.current && !result.current.deleted && existing.basePayload !== null) {
      const remote = this.decodeRemote(result.current);
      const merged = mergeEntryStates(decodeState(existing.basePayload), local, remote.state);
      if (merged.ok) {
        const mergedPayload = this.payloadOf(merged.state);
        if (mergedPayload.hash !== payload.hash) await this.applyToLocal(entryId, merged.state);
        const retry = await this.pushWithRetry({
          key: entryId, baseRevision: result.current.revision, mutationId: this.mutationIdFactory(),
          payloadText: mergedPayload.text, resolvesConflictId: result.conflictId,
        });
        if (!retry.conflict) {
          this.setAccepted(entryId, existing, mergedPayload.text, mergedPayload.hash, retry.revision);
          this.logInfo(`merged local push with remote changes for "${entryId}" at revision ${retry.revision}`);
          return;
        }
        existing.conflict = {
          id: retry.conflictId,
          remoteRevision: retry.current?.revision ?? result.current.revision,
          localHash: mergedPayload.hash,
        };
        this.save();
        return;
      }
    }

    existing.conflict = {
      id: result.conflictId,
      remoteRevision: result.current?.revision ?? null,
      localHash: payload.hash,
    };
    this.save();
    this.logWarn(`conflict on "${entryId}" (server conflict #${result.conflictId}); local override preserved, remote state left untouched.`);
  }
}
