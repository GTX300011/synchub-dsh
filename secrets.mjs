// Opt-in end-to-end encrypted credential file sync. Only AES-256-GCM
// ciphertext (wrapped in a SyncHub opaque item) is uploaded; the passphrase
// comes from an environment variable and is never stored, logged or sent.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { SyncHubError } from './client.mjs';

export const CREDENTIALS_SYNC_KEY = 'synchub/credentials';
const ENVELOPE_VERSION = 1;
const ALG = 'aes-256-gcm';
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };

export class CredentialsCryptoError extends Error {
  constructor(message, code = 'credentials_crypto_error') {
    super(message);
    this.name = 'CredentialsCryptoError';
    this.code = code;
  }
}

function deriveKey(passphrase, salt) {
  return scryptSync(passphrase, salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem,
  });
}

export function sealCredentials(passphrase, snapshot) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) throw new CredentialsCryptoError('credentials passphrase is empty');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv(ALG, key, iv);
  const plaintext = JSON.stringify({ v: 1, present: snapshot.present === true, data_b64: Buffer.from(snapshot.data ?? []).toString('base64') });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return JSON.stringify({
    v: ENVELOPE_VERSION, alg: ALG, kdf: 'scrypt',
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'),
  });
}

export function openCredentials(passphrase, envelopeText) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) throw new CredentialsCryptoError('credentials passphrase is empty');
  let env;
  try { env = JSON.parse(envelopeText); } catch { throw new CredentialsCryptoError('credential envelope is not JSON', 'invalid_envelope'); }
  if (!env || env.v !== 1 || env.alg !== ALG || env.kdf !== 'scrypt' || env.N !== SCRYPT.N || env.r !== SCRYPT.r || env.p !== SCRYPT.p) {
    throw new CredentialsCryptoError('unsupported credential envelope', 'invalid_envelope');
  }
  try {
    const key = deriveKey(passphrase, Buffer.from(env.salt, 'base64'));
    const decipher = createDecipheriv(ALG, key, Buffer.from(env.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(env.ciphertext, 'base64')), decipher.final()]).toString('utf8');
    const payload = JSON.parse(plaintext);
    if (!payload || payload.v !== 1 || typeof payload.present !== 'boolean') throw new Error('bad payload');
    return { present: payload.present, data: payload.present ? Buffer.from(payload.data_b64 || '', 'base64') : Buffer.alloc(0) };
  } catch (error) {
    throw new CredentialsCryptoError(`cannot decrypt credentials: wrong passphrase or corrupted ciphertext (${error.message})`, 'credentials_decrypt_failed');
  }
}

export function snapshotHash(snapshot) {
  const hash = createHash('sha256');
  hash.update(snapshot.present ? 'present\0' : 'absent\0');
  if (snapshot.present) hash.update(snapshot.data);
  return `sha256:${hash.digest('hex')}`;
}

function readLocalSnapshot(filePath) {
  try {
    return { present: true, data: fs.readFileSync(filePath) };
  } catch (error) {
    if (error?.code === 'ENOENT') return { present: false, data: Buffer.alloc(0) };
    throw error;
  }
}

function writeLocalSnapshot(filePath, snapshot) {
  if (!snapshot.present) {
    try { fs.unlinkSync(filePath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, snapshot.data, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function newState() {
  return { baselineRevision: 0, baselinePlainHash: null, conflictId: 0, pending: null, retryAt: 0 };
}

export class CredentialsSyncEngine {
  constructor({
    client, passphrase, filePath, state, persist = () => {}, logger = console,
    intervalMs = 2000, mutationIdFactory = randomUUID, now = () => Date.now(), key = CREDENTIALS_SYNC_KEY,
    eventDriven = false,
  }) {
    if (!client) throw new Error('CredentialsSyncEngine needs a SyncHub client');
    if (!passphrase) throw new Error('CredentialsSyncEngine needs a passphrase');
    if (!filePath) throw new Error('CredentialsSyncEngine needs a file path');
    this.client = client;
    this.passphrase = passphrase;
    this.filePath = filePath;
    this.state = state;
    if (!state.credentials || typeof state.credentials !== 'object') state.credentials = newState();
    else state.credentials = { ...newState(), ...state.credentials };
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

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    if (this.eventDriven) return;
    const loop = async () => {
      if (this.stopped) return;
      try { await this.tick(); } catch (error) {
        this.state.credentials.retryAt = this.now() + Math.max(5000, Math.min(30000, this.intervalMs * 5));
        try { this.persist(); } catch { /* best effort */ }
        this.logWarn(`credentials sync tick failed: ${error?.message ?? String(error)}`);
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
    try { await this.reconcile(); } finally { this.inTick = false; }
  }

  async readRemote() {
    let snapshot;
    try { snapshot = await this.client.getItem(this.key); } catch (error) {
      if (error instanceof SyncHubError && (error.status === 404 || error.code === 'item_not_found')) return null;
      throw error;
    }
    if (!snapshot || snapshot.deleted) return null;
    try {
      const plain = openCredentials(this.passphrase, snapshot.contentText);
      return { revision: Number(snapshot.revision), contentText: snapshot.contentText, plaintext: plain, plainHash: snapshotHash(plain) };
    } catch (error) {
      this.warnOnce(`decrypt:${snapshot.contentHash}:${error.code}`, `credentials sync blocked: ${error.message}`);
      return { invalid: true };
    }
  }

  async pushLocal(local, localHash, baseRevision) {
    const state = this.state.credentials;
    let envelope;
    try { envelope = sealCredentials(this.passphrase, local); } catch (error) {
      throw new Error(`cannot encrypt credentials: ${error.message}`);
    }
    // Reuse the same randomized envelope only for an idempotent retry of the same
    // plaintext at the same base; never store plaintext or the passphrase in state.
    const pending = state.pending;
    let mutationId;
    let payloadText;
    if (pending && pending.hash === localHash && Number(pending.baseRevision) === baseRevision) {
      mutationId = pending.mutationId;
      payloadText = pending.payloadText;
    } else {
      mutationId = this.mutationIdFactory();
      payloadText = envelope;
      state.pending = { mutationId, hash: localHash, baseRevision, payloadText };
      this.persist();
    }
    const result = await this.client.push({ key: this.key, baseRevision, mutationId, payloadText });
    if (result.conflict) {
      state.pending = null;
      state.conflictId = result.conflictId;
      this.persist();
      this.logWarn(`credentials conflict #${result.conflictId}: resolve it in the SyncHub console; open conflicts block automatic credential sync`);
      return;
    }
    state.pending = null;
    state.baselineRevision = Number(result.revision);
    state.baselinePlainHash = localHash;
    state.conflictId = 0;
    state.retryAt = 0;
    this.warned.clear();
    this.persist();
    this.logInfo(`uploaded encrypted credentials revision ${result.revision}`);
  }

  async applyRemoteAndCommit(remote) {
    const state = this.state.credentials;
    try {
      writeLocalSnapshot(this.filePath, remote.plaintext);
      const after = readLocalSnapshot(this.filePath);
      if (snapshotHash(after) !== remote.plainHash) throw new Error('local credentials file did not converge to remote snapshot');
      state.baselineRevision = remote.revision;
      state.baselinePlainHash = remote.plainHash;
      state.conflictId = 0;
      state.pending = null;
      state.retryAt = 0;
      this.warned.clear();
      this.persist();
      this.logInfo(`applied encrypted credentials revision ${remote.revision}`);
    } catch (error) {
      state.retryAt = this.now() + Math.max(30000, this.intervalMs * 5);
      this.persist();
      throw error;
    }
  }

  async reconcile() {
    const state = this.state.credentials;
    if (state.retryAt && this.now() < Number(state.retryAt)) return;
    const remote = await this.readRemote();
    if (remote?.invalid) return;
    if (state.conflictId) {
      let detail;
      try { detail = await this.client.getConflict(state.conflictId); } catch (error) {
        if (error instanceof SyncHubError && (error.status === 404 || error.code === 'conflict_not_found')) {
          state.conflictId = 0; this.persist();
        } else throw error;
      }
      if (detail?.status === 'open') return;
      if (detail?.status === 'resolved' || detail?.status === 'superseded') {
        const fresh = await this.readRemote();
        if (!fresh || fresh.invalid) {
          if (!fresh) { state.conflictId = 0; this.persist(); return; }
          return;
        }
        await this.applyRemoteAndCommit(fresh);
        return;
      }
    }
    const local = readLocalSnapshot(this.filePath);
    const localHash = snapshotHash(local);
    if (!remote) {
      const hadState = state.baselinePlainHash !== null || state.baselineRevision !== 0 || state.conflictId !== 0 || state.pending !== null;
      state.baselineRevision = 0; state.baselinePlainHash = null; state.conflictId = 0; state.pending = null;
      if (!local.present) { if (hadState) this.persist(); return; }
      await this.pushLocal(local, localHash, 0);
      return;
    }
    if (state.baselinePlainHash === null || typeof state.baselinePlainHash !== 'string') {
      await this.applyRemoteAndCommit(remote);
      return;
    }
    if (localHash === remote.plainHash) {
      const already = state.baselineRevision === remote.revision && state.baselinePlainHash === remote.plainHash
        && state.conflictId === 0 && state.pending === null && state.retryAt === 0;
      if (already) return;
      state.baselineRevision = remote.revision; state.baselinePlainHash = remote.plainHash;
      state.conflictId = 0; state.pending = null; state.retryAt = 0;
      this.persist();
      return;
    }
    const localChanged = localHash !== state.baselinePlainHash;
    const remoteChanged = remote.plainHash !== state.baselinePlainHash;
    if (!localChanged && remoteChanged) { await this.applyRemoteAndCommit(remote); return; }
    if (localChanged && !remoteChanged) { await this.pushLocal(local, localHash, remote.revision); return; }
    if (localChanged && remoteChanged) { await this.pushLocal(local, localHash, Number(state.baselineRevision) || 0); return; }
    state.baselinePlainHash = null; state.baselineRevision = 0; this.persist();
    await this.applyRemoteAndCommit(remote);
  }
}
