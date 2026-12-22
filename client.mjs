// SyncHub client for the DSH adapter. WebSocket (synchub.v1) is the primary
// transport: pull/push/snapshot and realtime hints all share one connection.
// HTTP is kept only when a fetchImpl is explicitly injected (unit tests/legacy).

export class SyncHubError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'SyncHubError';
    this.status = options.status ?? 0;
    this.code = options.code ?? 'request_failed';
    this.body = options.body;
  }
}

function decodeSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const deleted = raw.deleted === true;
  return {
    key: raw.key,
    revision: Number(raw.revision),
    deleted,
    contentText: deleted ? null : Buffer.from(raw.content_b64 ?? '', 'base64').toString('utf8'),
    contentHash: raw.content_hash ?? '',
    size: Number(raw.size ?? 0),
    updatedAt: raw.updated_at ?? '',
  };
}

function changeList(raw) {
  return Array.isArray(raw?.changes) ? raw.changes.map(change => ({
    seq: Number(change.seq), key: change.key, revision: Number(change.revision),
    deleted: change.deleted === true, contentHash: change.content_hash ?? '',
    deviceId: change.device_id ?? '', createdAt: change.created_at ?? '',
  })) : [];
}

export class SyncHubClient {
  constructor({
    serverUrl, token, workspace, fetchImpl = undefined, timeoutMs = 15_000,
    WebSocketImpl = globalThis.WebSocket, transport = undefined, syncLog = null,
  }) {
    if (!serverUrl) throw new Error('serverUrl is required');
    if (!token) throw new Error('device token is required');
    if (!workspace) throw new Error('workspace is required');
    this.serverUrl = serverUrl.replace(/\/+$/, '');
    this.token = token;
    this.workspace = workspace;
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null;
    this.WebSocketImpl = WebSocketImpl;
    this.timeoutMs = timeoutMs;
    this.syncLog = syncLog;
    this.transport = transport || (this.fetchImpl ? 'http' : 'websocket');
    this.ws = null;
    this.wsReady = false;
    this.connecting = null;
    this.closed = false;
    this.seq = 0;
    this.pending = new Map();
    this.eventListeners = new Set();
    this.statusListeners = new Set();
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.everConnected = false;
    this.fatalError = null;
  }

  workspacePath(suffix = '') {
    return `/v1/workspaces/${encodeURIComponent(this.workspace)}${suffix}`;
  }

  onEvent(listener) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onStatus(listener) {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  emitStatus(state, detail = {}) {
    for (const listener of [...this.statusListeners]) {
      try { listener({ state, ...detail }); } catch { /* observers must not break sync */ }
    }
  }

  emitEvent(event) {
    for (const listener of [...this.eventListeners]) {
      try { listener(event); } catch { /* observers must not break sync */ }
    }
  }

  websocketURL() {
    const base = this.serverUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    return base + this.workspacePath('/realtime');
  }

  scheduleReconnect() {
    if (this.closed || this.fatalError || this.reconnectTimer) return;
    const base = Math.min(30_000, 500 * (2 ** Math.min(this.reconnectAttempt, 6)));
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => { /* close listener schedules the next retry */ });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  async connect() {
    if (this.transport !== 'websocket') return;
    if (this.wsReady) return;
    if (this.connecting) return this.connecting;
    if (this.closed) throw new SyncHubError('SyncHub client is closed', { code: 'client_closed' });
    if (this.fatalError) throw this.fatalError;
    if (typeof this.WebSocketImpl !== 'function') {
      throw new SyncHubError('WebSocket is not available in this runtime', { code: 'websocket_unavailable' });
    }
    this.connecting = new Promise((resolve, reject) => {
      let settled = false;
      let socket;
      try {
        socket = new this.WebSocketImpl(this.websocketURL(), ['synchub.v1', `synchub.token.${this.token}`]);
      } catch (error) {
        this.connecting = null;
        reject(new SyncHubError(`WebSocket create failed: ${error?.message ?? error}`, { code: 'network_error' }));
        return;
      }
      this.ws = socket;
      this.emitStatus('connecting');
      socket.addEventListener('message', event => {
        let message;
        try { message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')); } catch { return; }
        if (message?.type === 'ready') {
          this.wsReady = true;
          const reconnected = this.everConnected;
          this.everConnected = true;
          this.reconnectAttempt = 0;
          this.emitStatus('ready', { reconnected });
          this.emitEvent(message);
          if (!settled) { settled = true; resolve(); }
          return;
        }
        if (message?.type === 'res') {
          const pending = this.pending.get(message.id);
          if (!pending) return;
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.ok === true) {
            pending.resolve(message.result ?? null);
          } else {
            const error = message.error ?? {};
            pending.reject(new SyncHubError(
              `${pending.method} failed (${error.status ?? 0} ${error.code ?? 'error'}): ${error.message ?? ''}`,
              { status: Number(error.status) || 0, code: error.code ?? 'request_failed', body: message },
            ));
          }
          return;
        }
        this.emitEvent(message);
      });
      socket.addEventListener('close', event => {
        this.wsReady = false;
        if (this.ws === socket) this.ws = null;
        this.connecting = null;
        const error = new SyncHubError(`WebSocket disconnected (${event.code}${event.reason ? ` ${event.reason}` : ''})`, {
          code: 'network_error', status: 0,
        });
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(error);
        }
        this.pending.clear();
        if (!settled) { settled = true; reject(error); }
        if (this.closed) return;
        if (event.code === 1000 && (event.reason === 'TokenRevoked' || event.reason === 'TokenRotated')) {
          this.fatalError = new SyncHubError(`SyncHub token is no longer valid (${event.reason}); update the connection token`, {
            code: event.reason === 'TokenRevoked' ? 'token_revoked' : 'token_rotated', status: 401,
          });
          this.emitStatus('fatal', { error: this.fatalError });
          return;
        }
        this.emitStatus('disconnected', { code: event.code, reason: event.reason });
        this.scheduleReconnect();
      });
      socket.addEventListener('error', () => {
        // A close event always follows and owns rejection/reconnect.
      });
    });
    return this.connecting;
  }

  close() {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    try { this.ws?.close(1000, 'client closing'); } catch { /* ignore */ }
    this.ws = null;
    this.wsReady = false;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new SyncHubError('SyncHub client closed', { code: 'client_closed' }));
    }
    this.pending.clear();
  }

  async wsRequest(method, params = {}) {
    await this.connect();
    if (!this.ws || !this.wsReady) {
      throw new SyncHubError(`${method} failed: WebSocket is not connected`, { code: 'network_error' });
    }
    const id = `c${++this.seq}`;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SyncHubError(`${method} timed out after ${this.timeoutMs}ms`, { code: 'network_error' }));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify({ type: 'req', id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new SyncHubError(`${method} send failed: ${error?.message ?? error}`, { code: 'network_error' }));
      }
    });
  }

  /* Legacy HTTP transport (used only when fetchImpl is explicitly supplied). */
  async request(method, path, body, { allowConflict = false } = {}) {
    if (!this.fetchImpl) throw new SyncHubError('HTTP transport is not configured', { code: 'transport_unavailable' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const headers = { Authorization: `Bearer ${this.token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await this.fetchImpl(this.serverUrl + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal,
      });
    } catch (error) {
      const reason = error?.name === 'AbortError' ? `request timed out after ${this.timeoutMs}ms` : error.message;
      throw new SyncHubError(`SyncHub request failed: ${reason}`, { code: 'network_error' });
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { /* handled below */ } }
    if (response.ok) return data;
    if (allowConflict && response.status === 409 && data?.status === 'conflict') {
      return { conflict: true, conflictId: Number(data.conflict_id), current: decodeSnapshot(data.current), message: data.message ?? '' };
    }
    const code = data?.error?.code ?? `http_${response.status}`;
    const message = data?.error?.message ?? (text || response.statusText || 'SyncHub request failed');
    throw new SyncHubError(`${method} ${path} failed (${response.status} ${code}): ${message}`, {
      status: response.status, code, body: data,
    });
  }

  async pull(since, limit = 200) {
    if (this.transport === 'http') {
      const data = await this.request('GET', this.workspacePath(`/changes?since=${encodeURIComponent(String(since))}&limit=${encodeURIComponent(String(limit))}`));
      return { cursor: Number(data.cursor), hasMore: data.has_more === true, changes: changeList(data) };
    }
    const data = await this.wsRequest('pull', { since, limit });
    return { cursor: Number(data.cursor), hasMore: data.has_more === true, changes: changeList(data) };
  }

  async snapshot({ afterId = 0, limit = 200, cursor = undefined } = {}) {
    const params = { after_id: afterId, limit };
    if (cursor !== undefined) params.cursor = cursor;
    let data;
    if (this.transport === 'http') {
      const query = new URLSearchParams({ limit: String(limit), after_id: String(afterId) });
      if (cursor !== undefined) query.set('cursor', String(cursor));
      data = await this.request('GET', this.workspacePath(`/snapshot?${query}`));
    } else {
      data = await this.wsRequest('snapshot', params);
    }
    return {
      cursor: Number(data.cursor), hasMore: data.has_more === true,
      nextAfterId: Number(data.next_after_id ?? 0),
      items: Array.isArray(data.items) ? data.items : [],
    };
  }

  async getItem(key) {
    if (this.transport === 'http') {
      return decodeSnapshot(await this.request('GET', this.workspacePath(`/item?key=${encodeURIComponent(key)}`)));
    }
    return decodeSnapshot(await this.wsRequest('get_item', { key }));
  }

  async getRevision(key, revision) {
    if (this.transport === 'http') {
      return decodeSnapshot(await this.request('GET', this.workspacePath(`/revision?key=${encodeURIComponent(key)}&revision=${encodeURIComponent(String(revision))}`)));
    }
    return decodeSnapshot(await this.wsRequest('get_revision', { key, revision }));
  }

  async listRevisions(key, { limit = 100, offset = 0 } = {}) {
    if (this.transport === 'http') {
      return await this.request('GET', this.workspacePath(`/revisions?key=${encodeURIComponent(key)}&limit=${limit}&offset=${offset}`));
    }
    return await this.wsRequest('list_revisions', { key, limit, offset });
  }

  async push({ key, baseRevision, mutationId, payloadText, resolvesConflictId = 0, deleted = false }) {
    let result;
    if (this.transport === 'http') {
      result = await this.request('POST', this.workspacePath('/push'), {
        key, base_revision: baseRevision, mutation_id: mutationId, deleted,
        ...(deleted ? {} : { content_b64: Buffer.from(payloadText ?? '', 'utf8').toString('base64') }),
        ...(resolvesConflictId ? { resolves_conflict_id: resolvesConflictId } : {}),
      }, { allowConflict: true });
    } else {
      result = await this.wsRequest('push', {
        key, base_revision: baseRevision, mutation_id: mutationId, deleted,
        ...(deleted ? {} : { content_b64: Buffer.from(payloadText ?? '', 'utf8').toString('base64') }),
        ...(resolvesConflictId ? { resolves_conflict_id: resolvesConflictId } : {}),
      });
    }
    if (result?.conflict || result?.status === 'conflict') {
      const conflictCategory = key.startsWith('synchub/folders/') ? 'folders' : key === 'synchub/plugins' ? 'plugins' : key === 'synchub/credentials' ? 'credentials' : 'config';
      this.syncLog?.record({
        type: 'receive', category: conflictCategory,
        action: conflictCategory === 'folders' ? '文件夹冲突' : conflictCategory === 'plugins' ? '插件清单冲突' : conflictCategory === 'credentials' ? '凭据文件冲突' : '配置冲突',
        key, status: 'error', message: `服务器已有并发修改 · conflict #${Number(result.conflictId ?? result.conflict_id)}`,
      });
      return {
        conflict: true, conflictId: Number(result.conflictId ?? result.conflict_id),
        current: decodeSnapshot(result.current), message: result.message ?? '',
      };
    }
    const category = key.startsWith('synchub/folders/') ? 'folders' : key === 'synchub/plugins' ? 'plugins' : key === 'synchub/credentials' ? 'credentials' : 'config';
    const actionLabel = category === 'folders' ? '文件夹同步' : category === 'plugins' ? '插件清单' : category === 'credentials' ? '凭据文件' : '配置修改';
    this.syncLog?.record({ type: 'send', category, action: actionLabel, key, status: 'success', count: true });
    this.syncLog?.record({
      type: 'receive', category, action: `${actionLabel} ACK确认`, key, status: 'success',
      message: `r${Number(result.revision)} · seq #${Number(result.seq)}`,
    });
    return {
      conflict: false, status: result.status, revision: Number(result.revision),
      seq: Number(result.seq), contentHash: result.content_hash ?? '',
    };
  }

  async pushBatch({ items }) {
    if (this.transport === 'http') {
      return await this.request('POST', this.workspacePath('/batch'), { items });
    }
    return await this.wsRequest('push_batch', { items });
  }

  async listConflicts(status = 'open') {
    let data;
    if (this.transport === 'http') {
      data = await this.request('GET', this.workspacePath(`/conflicts?status=${encodeURIComponent(status)}`));
    } else {
      data = await this.wsRequest('list_conflicts', { status });
    }
    return Array.isArray(data?.conflicts) ? data.conflicts : [];
  }

  async getConflict(id) {
    if (this.transport === 'http') {
      return await this.request('GET', this.workspacePath(`/conflicts/${encodeURIComponent(String(id))}`));
    }
    return await this.wsRequest('get_conflict', { id: Number(id) });
  }
}
