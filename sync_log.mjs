// Local sync log mirroring FNS's Obsidian plugin behavior:
// - up to 5000 non-error records plus a separate cap of 1000 error records
// - oldest non-error entries are evicted first; errors have their own cap
// - newest entries are returned first
// - optionally persisted as a local JSONL file (0600) and never uploaded
import fs from 'node:fs';
import path from 'node:path';
import { normalizeConnectionLogEntry } from './connection.mjs';

export const MAX_SYNC_LOGS = 5000;
export const MAX_SYNC_FAILED_LOGS = 1000;
export const MAX_SYNC_NOTICES = 50;

const CATEGORY_LABELS = {
  config: '配置', plugins: '插件', credentials: '凭据', folders: '文件夹', skills: '技能', mcp: 'MCP', connection: '连接', summary: '信息', other: '其他',
};

export class SyncLogStore {
  constructor({ maxLogs = MAX_SYNC_LOGS, maxFailedLogs = MAX_SYNC_FAILED_LOGS, now = () => Date.now(), filePath = null } = {}) {
    this.maxLogs = maxLogs;
    this.maxFailedLogs = maxFailedLogs;
    this.now = now;
    this.filePath = filePath || null;
    this.logs = [];
    this.notices = [];
    this.nextId = 1;
    this.nextNoticeId = 1;
    this.runSeq = 0;
    this.activeRun = null;
    this.fileLines = 0;
    if (this.filePath) this.loadFromDisk();
  }

  loadFromDisk() {
    if (!this.filePath) return;
    let raw = '';
    try { raw = fs.readFileSync(this.filePath, 'utf8'); }
    catch (error) { if (error?.code !== 'ENOENT') { /* treat unreadable log as empty */ } return; }
    const loaded = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (!entry || typeof entry !== 'object' || typeof entry.action !== 'string' || typeof entry.timestamp !== 'number') continue;
        loaded.push(normalizeConnectionLogEntry({
          id: Number.isFinite(Number(entry.id)) ? Number(entry.id) : loaded.length + 1,
          timestamp: entry.timestamp,
          type: typeof entry.type === 'string' ? entry.type : 'info',
          category: typeof entry.category === 'string' ? entry.category : 'other',
          action: entry.action,
          key: typeof entry.key === 'string' ? entry.key : '',
          status: typeof entry.status === 'string' ? entry.status : 'success',
          message: typeof entry.message === 'string' ? entry.message : '',
          categoryLabel: typeof entry.categoryLabel === 'string' ? entry.categoryLabel : (CATEGORY_LABELS[entry.category] || CATEGORY_LABELS.other),
          ...(entry.stats && typeof entry.stats === 'object' ? { stats: entry.stats } : {}),
          ...(Number.isFinite(Number(entry.failures)) ? { failures: Number(entry.failures) } : {}),
          ...(Number.isFinite(Number(entry.durationMs)) ? { durationMs: Number(entry.durationMs) } : {}),
          ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
        }));
      } catch { /* skip corrupt line */ }
    }
    // Replay through the same retention rules so the reloaded view is
    // identical to the live one (errors keep their separate bucket).
    this.logs = [];
    for (const entry of loaded) {
      this.logs.push(entry);
      this.enforceCaps();
    }
    this.nextId = Math.max(0, ...this.logs.map(entry => entry.id)) + 1;
    this.fileLines = raw ? raw.split(/\r?\n/).filter(Boolean).length : 0;
    if (this.fileLines > this.maxLogs + this.maxFailedLogs) this.compactToDisk();
  }

  appendToDisk(entry) {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
      this.fileLines += 1;
      if (this.fileLines > Math.max(600, (this.maxLogs + this.maxFailedLogs) * 2)) this.compactToDisk();
    } catch { /* logging must never break sync */ }
  }

  compactToDisk() {
    if (!this.filePath) return;
    try {
      const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      const body = this.logs.length ? `${this.logs.map(entry => JSON.stringify(entry)).join('\n')}\n` : '';
      fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
      this.fileLines = this.logs.length;
    } catch { /* best effort */ }
  }

  errorCount() {
    let count = 0;
    for (const entry of this.logs) if (entry.status === 'error') count += 1;
    return count;
  }

  enforceCaps() {
    while (this.logs.length > this.maxLogs) {
      const index = this.logs.findIndex(entry => entry.status !== 'error');
      if (index < 0) break;
      this.logs.splice(index, 1);
    }
    let errors = this.errorCount();
    while (errors > this.maxFailedLogs) {
      const index = this.logs.findIndex(entry => entry.status === 'error');
      if (index < 0) break;
      this.logs.splice(index, 1);
      errors -= 1;
    }
  }

  record({ type = 'info', category = 'other', action = '', key = '', status = 'success', message = '', count = false, ...extra } = {}) {
    const entry = {
      id: this.nextId++, timestamp: this.now(), type, category, action, key, status, message,
      categoryLabel: CATEGORY_LABELS[category] || CATEGORY_LABELS.other, ...extra,
    };
    this.logs.push(entry);
    if (this.activeRun && count && entry.status !== 'error') {
      this.activeRun.changed[category]?.add(key || `${action}-${entry.id}`);
    }
    this.enforceCaps();
    this.appendToDisk(entry);
    return entry;
  }

  pushNotice(kind, text) {
    const notice = { id: this.nextNoticeId++, timestamp: this.now(), kind, text };
    this.notices.push(notice);
    if (this.notices.length > MAX_SYNC_NOTICES) this.notices.splice(0, this.notices.length - MAX_SYNC_NOTICES);
    return notice;
  }

  startRun({ reason = 'startup', notify = false } = {}) {
    const run = {
      id: ++this.runSeq, reason, notify, startedAt: this.now(),
      changed: { config: new Set(), plugins: new Set(), credentials: new Set(), folders: new Set(), skills: new Set(), mcp: new Set() },
    };
    this.activeRun = run;
    if (notify) this.pushNotice('start', '开始同步');
    return run;
  }

  finishRun({ failures = 0, reason = '' } = {}) {
    const run = this.activeRun;
    if (!run) return null;
    this.activeRun = null;
    const stats = {
      config: run.changed.config.size,
      plugins: run.changed.plugins.size,
      credentials: run.changed.credentials.size,
      folders: run.changed.folders.size,
      skills: run.changed.skills.size,
      mcp: run.changed.mcp.size,
    };
    const entry = this.record({
      type: 'info', category: 'summary', action: '同步完成 (增量)',
      status: 'success', count: false,
      message: '',
      stats, failures, durationMs: Math.max(0, this.now() - run.startedAt), reason,
    });
    if (run.notify) {
      this.pushNotice('complete', failures > 0 ? `同步完成，其中 ${failures} 项失败` : '同步完成');
    }
    return entry;
  }

  snapshot({ limit = 200 } = {}) {
    const bound = Math.max(1, Math.min(5000, Number(limit) || 200));
    const newest = [...this.logs].reverse();
    return {
      logs: newest.slice(0, bound),
      total: this.logs.length,
      errorCount: this.errorCount(),
      limits: { maxLogs: this.maxLogs, maxFailedLogs: this.maxFailedLogs },
      notices: this.notices.map(notice => ({ ...notice })),
      active: Boolean(this.activeRun),
      inMemory: !this.filePath,
      persisted: Boolean(this.filePath),
    };
  }

  clear() {
    this.logs = [];
    this.notices = [];
    this.activeRun = null;
    if (this.filePath) {
      try { fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 }); fs.writeFileSync(this.filePath, '', { encoding: 'utf8', mode: 0o600 }); } catch { /* best effort */ }
      this.fileLines = 0;
    }
    return { ok: true };
  }
}
