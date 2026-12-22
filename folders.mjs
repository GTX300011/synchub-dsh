// Optional selected-folder sync. Each selected folder is mirrored as one
// opaque SyncHub item under `synchub/folders/<name>`; the item is a canonical
// snapshot of relative file paths + base64 contents. Local changes and remote
// changes use the same CAS/conflict rules as config entries; concurrent folder
// edits produce a server conflict and block local writes until resolved.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { SyncHubError } from './client.mjs';
import { hashText } from './payload.mjs';

export const FOLDER_SYNC_PREFIX = 'synchub/folders/';
export const MAX_FOLDER_FILES = 2000;
export const MAX_FOLDER_FILE_BYTES = 1024 * 1024;
export const MAX_FOLDER_TOTAL_BYTES = 2 * 1024 * 1024;

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'sessions', 'attachments', 'dsh-runtimes', 'electron-user-data',
  'logs', 'cache', 'recovery', 'repos', 'state',
]);
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db', '.credentials.yaml', 'pairing.json', '.env']);

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function safeRelative(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0') || parts.some(part => !part || part === '.' || part === '..')) {
    throw Object.assign(new Error(`unsafe relative path: ${filePath}`), { code: 'unsafe_folder_path' });
  }
  return normalized;
}

export function folderKey(name) {
  return `${FOLDER_SYNC_PREFIX}${encodeURIComponent(String(name))}`;
}

function folderError(message, code) {
  return Object.assign(new Error(message), { code });
}

export function scanFolder(folder, {
  maxFiles = MAX_FOLDER_FILES, maxFileBytes = MAX_FOLDER_FILE_BYTES, maxTotalBytes = MAX_FOLDER_TOTAL_BYTES,
} = {}) {
  const root = path.resolve(String(folder?.path || ''));
  let stat;
  try { stat = fs.statSync(root); } catch (error) {
    throw folderError(`folder "${folder?.name || root}" is unavailable: ${error.message}`, 'folder_unavailable');
  }
  if (!stat.isDirectory()) throw folderError(`folder "${folder?.name || root}" is not a directory`, 'folder_not_directory');
  const files = [];
  let totalBytes = 0;
  const walk = (dir, relBase) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (error) { throw folderError(`cannot read folder "${relBase || folder.name}": ${error.message}`, 'folder_unreadable'); }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), relBase ? `${relBase}/${entry.name}` : entry.name);
        continue;
      }
      if (!entry.isFile() || SKIP_FILES.has(entry.name)) continue;
      const relative = safeRelative(relBase ? `${relBase}/${entry.name}` : entry.name);
      const fullPath = path.join(dir, entry.name);
      const size = fs.statSync(fullPath).size;
      if (size > maxFileBytes) throw folderError(`file "${relative}" is larger than ${maxFileBytes} bytes`, 'folder_file_too_large');
      if (files.length + 1 > maxFiles) throw folderError(`folder has more than ${maxFiles} files`, 'folder_too_many_files');
      totalBytes += size;
      if (totalBytes > maxTotalBytes) throw folderError(`folder content exceeds ${maxTotalBytes} bytes`, 'folder_too_large');
      const content = fs.readFileSync(fullPath);
      files.push({ path: relative, size: content.length, sha256: sha256(content), content_b64: content.toString('base64') });
    }
  };
  walk(root, '');
  files.sort((a, b) => a.path.localeCompare(b.path));
  const text = JSON.stringify({ v: 1, name: folder.name, files });
  return {
    text, hash: hashText(text), name: folder.name, files,
    paths: files.map(file => file.path), count: files.length, bytes: totalBytes,
  };
}

export function parseFolderSnapshot(text) {
  let payload;
  try { payload = JSON.parse(text); } catch { throw folderError('remote folder snapshot is not JSON', 'invalid_folder_snapshot'); }
  if (!payload || payload.v !== 1 || !Array.isArray(payload.files)) throw folderError('unsupported remote folder snapshot', 'invalid_folder_snapshot');
  const seen = new Set();
  const files = [];
  for (const raw of payload.files) {
    const relative = safeRelative(raw?.path);
    if (seen.has(relative)) throw folderError(`duplicate folder path: ${relative}`, 'invalid_folder_snapshot');
    seen.add(relative);
    const buffer = Buffer.from(String(raw.content_b64 || ''), 'base64');
    if (buffer.length !== Number(raw.size) || sha256(buffer) !== raw.sha256) {
      throw folderError(`folder snapshot checksum mismatch for ${relative}`, 'invalid_folder_snapshot');
    }
    files.push({ path: relative, size: buffer.length, sha256: raw.sha256, content: buffer });
  }
  return { name: payload.name, files };
}

function insideRoot(root, relative) {
  const target = path.resolve(root, ...relative.split('/'));
  if (target !== root && !target.startsWith(root + path.sep)) throw folderError(`folder path escapes root: ${relative}`, 'unsafe_folder_path');
  return target;
}

function writeAtomically(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    if (fs.lstatSync(target).isSymbolicLink()) fs.unlinkSync(target);
  } catch { /* does not exist */ }
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, target);
}

export function applyFolderSnapshot(folder, snapshot, baseFiles = []) {
  const root = path.resolve(String(folder.path));
  fs.mkdirSync(root, { recursive: true });
  const wanted = new Map(snapshot.files.map(file => [safeRelative(file.path), file]));
  for (const [relative, file] of wanted) {
    const target = insideRoot(root, relative);
    let current = null;
    try { current = fs.readFileSync(target); } catch { /* missing */ }
    if (current && sha256(current) === file.sha256) continue;
    writeAtomically(target, file.content);
  }
  // Only delete files that belonged to the previous base snapshot; never wipe
  // unrelated files the user placed in the folder since.
  for (const relative of baseFiles) {
    let normalized;
    try { normalized = safeRelative(relative); } catch { continue; }
    if (wanted.has(normalized)) continue;
    const target = insideRoot(root, normalized);
    try { fs.unlinkSync(target); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
  return { written: wanted.size, removed: baseFiles.filter(relative => !wanted.has(relative)).length };
}

function newFolderState() {
  return { serverRevision: 0, baseHash: null, baseFiles: [], conflictId: 0, conflictRevision: 0 };
}

export class FolderSyncEngine {
  constructor({
    client, folders = [], state, persist = () => {}, logger = console, syncLog = null,
  }) {
    if (!client) throw new Error('FolderSyncEngine needs a SyncHub client');
    this.client = client;
    this.folders = [...folders];
    this.state = state;
    if (!state.folders || typeof state.folders !== 'object') state.folders = {};
    this.persist = persist;
    this.logger = logger;
    this.syncLog = syncLog;
    this.inTick = false;
    this.stopped = true;
  }

  logInfo(message) {
    try { (this.logger?.info ?? this.logger?.log)?.call(this.logger, `[synchub] ${message}`); } catch { /* ignore */ }
  }

  logWarn(message) {
    try { (this.logger?.warn ?? this.logger?.log)?.call(this.logger, `[synchub] ${message}`); } catch { /* ignore */ }
  }

  ensureState(name) {
    const existing = this.state.folders[name];
    if (!existing || typeof existing !== 'object') this.state.folders[name] = newFolderState();
    else this.state.folders[name] = { ...newFolderState(), ...existing };
    return this.state.folders[name];
  }

  start() { this.stopped = false; }
  stop() { this.stopped = true; }

  acceptLocal(state, local, revision) {
    state.serverRevision = Number(revision) || 0;
    state.baseHash = local.hash;
    state.baseFiles = local.paths;
    state.conflictId = 0;
    state.conflictRevision = 0;
    this.persist();
  }

  acceptRemote(state, remote, remoteHash, files) {
    state.serverRevision = Number(remote.revision) || 0;
    state.baseHash = remoteHash;
    state.baseFiles = files.map(file => safeRelative(file.path));
    state.conflictId = 0;
    state.conflictRevision = 0;
    this.persist();
  }

  recordConflict(state, result, remote) {
    state.conflictId = Number(result.conflictId) || 0;
    state.conflictRevision = Number(remote?.revision ?? result.current?.revision ?? state.serverRevision) || 0;
    this.persist();
    this.logWarn(`folder conflict #${state.conflictId}; local folder snapshot is blocked until the server conflict is resolved`);
  }

  recordReceive(key, remote) {
    this.syncLog?.record({
      type: 'receive', category: 'folders', action: '文件夹同步', key,
      status: 'success', message: `r${remote.revision}`, count: true,
    });
  }

  async syncFolder(folder) {
    const state = this.ensureState(folder.name);
    const key = folderKey(folder.name);
    let local;
    try {
      local = scanFolder(folder);
    } catch (error) {
      this.logWarn(`folder "${folder.name}" skipped: ${error.message}`);
      this.syncLog?.record({ type: 'error', category: 'folders', action: '文件夹同步失败', key, status: 'error', message: error.message });
      return;
    }
    let remote = null;
    try {
      remote = await this.client.getItem(key);
    } catch (error) {
      if (!(error instanceof SyncHubError) || (error.status !== 404 && error.code !== 'item_not_found')) throw error;
    }
    if (remote?.deleted) remote = null;
    const remoteText = remote?.contentText ?? null;
    const remoteHash = remoteText !== null ? hashText(remoteText) : null;

    // A previously recorded conflict blocks local writes. If the remote
    // revision advances (resolved by the console, or superseded), adopt it.
    if (state.conflictId) {
      if (remote && Number(remote.revision) > Number(state.conflictRevision || 0)) {
        const snapshot = parseFolderSnapshot(remote.contentText);
        applyFolderSnapshot(folder, snapshot, state.baseFiles);
        this.acceptRemote(state, remote, remoteHash, snapshot.files);
        this.recordReceive(key, remote);
        this.logInfo(`folder "${folder.name}" adopted resolved remote revision ${remote.revision}`);
        return;
      }
      if (remoteHash && remoteHash === local.hash) {
        this.acceptRemote(state, remote, remoteHash, parseFolderSnapshot(remote.contentText).files);
        return;
      }
      return;
    }

    if (remoteHash && remoteHash === local.hash) {
      if (Number(remote.revision) !== Number(state.serverRevision) || state.baseHash !== local.hash) {
        this.acceptRemote(state, remote, remoteHash, parseFolderSnapshot(remote.contentText).files);
      }
      return;
    }

    if (!remote) {
      if (local.count === 0 && (state.baseHash === null || state.baseHash === local.hash)) {
        if (state.baseHash !== local.hash) this.acceptLocal(state, local, 0);
        return;
      }
      const baseRevision = Number(state.serverRevision) || 0;
      const result = await this.client.push({
        key, baseRevision, mutationId: randomUUID(), payloadText: local.text,
      });
      if (result.conflict) { this.recordConflict(state, result, result.current); return; }
      this.acceptLocal(state, local, result.revision);
      this.logInfo(`folder "${folder.name}" pushed revision ${result.revision}`);
      return;
    }

    const baseHash = state.baseHash ?? null;
    if (baseHash === null) {
      if (local.count === 0) {
        const snapshot = parseFolderSnapshot(remote.contentText);
        applyFolderSnapshot(folder, snapshot, []);
        this.acceptRemote(state, remote, remoteHash, snapshot.files);
        this.recordReceive(key, remote);
        return;
      }
      // No common base and both sides have content: use base 0 so the server
      // preserves the remote revision and records local content as a conflict
      // candidate instead of silently overwriting the other device.
      const result = await this.client.push({
        key, baseRevision: 0, mutationId: randomUUID(), payloadText: local.text,
      });
      if (result.conflict) { this.recordConflict(state, result, remote); return; }
      this.acceptLocal(state, local, result.revision);
      return;
    }

    const localChanged = local.hash !== baseHash;
    const remoteChanged = remoteHash !== baseHash;
    if (!localChanged && remoteChanged) {
      const snapshot = parseFolderSnapshot(remote.contentText);
      applyFolderSnapshot(folder, snapshot, state.baseFiles);
      this.acceptRemote(state, remote, remoteHash, snapshot.files);
      this.recordReceive(key, remote);
      this.logInfo(`folder "${folder.name}" applied remote revision ${remote.revision}`);
      return;
    }
    if (localChanged) {
      // Both sides diverged from the same base: send the old base revision so
      // the server rejects the write as a conflict rather than treating the
      // latest remote revision as the base and overwriting it.
      const baseRevision = remoteChanged ? (Number(state.serverRevision) || 0) : Number(remote.revision);
      const result = await this.client.push({
        key, baseRevision, mutationId: randomUUID(), payloadText: local.text,
      });
      if (result.conflict) { this.recordConflict(state, result, remote); return; }
      this.acceptLocal(state, local, result.revision);
      this.logInfo(`folder "${folder.name}" pushed revision ${result.revision}`);
    }
  }

  async tick() {
    if (this.inTick) return;
    this.inTick = true;
    try {
      for (const folder of this.folders) {
        try { await this.syncFolder(folder); }
        catch (error) {
          if (this.stopped) break;
          this.logWarn(`folder "${folder.name}" sync failed: ${error?.message ?? error}`);
          this.syncLog?.record({
            type: 'error', category: 'folders', action: '文件夹同步失败', key: folderKey(folder.name),
            status: 'error', message: error?.message ?? String(error),
          });
        }
      }
    } finally { this.inTick = false; }
  }
}
