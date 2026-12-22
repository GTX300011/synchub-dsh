// Local-only change monitor. DSH has no vault events and Node's fs.watch is
// unreliable on Windows (libuv assertion in fs-event.c), so this monitors the
// profile files and selected folders with local fs.stat snapshots. This is
// filesystem monitoring, not network polling: no SyncHub HTTP request is made
// unless a local file actually changed.
import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'sessions', 'attachments', 'dsh-runtimes', 'electron-user-data',
  'logs', 'cache', 'recovery', 'repos', 'state',
]);

function statSignature(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

function directorySignature(root) {
  const parts = [];
  const walk = (dir, rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const relative = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(full, relative);
      } else if (entry.isFile()) {
        parts.push(`${relative}=${statSignature(full)}`);
      }
    }
  };
  walk(root, '');
  return parts.join('|');
}

export class LocalWatcher {
  constructor({ targets = [], debounceMs = 800, intervalMs = 900, onChange = () => {}, logger = console } = {}) {
    this.targets = targets.filter(target => target && (target.path || typeof target === 'string'));
    this.debounceMs = Math.max(100, Number(debounceMs) || 800);
    this.intervalMs = Math.max(250, Number(intervalMs) || 900);
    this.onChange = onChange;
    this.logger = logger;
    this.signatures = new Map();
    this.timer = null;
    this.debounceTimer = null;
    this.stopped = true;
  }

  logWarn(message) {
    try { (this.logger?.warn ?? this.logger?.log)?.call(this.logger, `[synchub] ${message}`); } catch { /* ignore */ }
  }

  signatureOf(target) {
    const absolute = path.resolve(String(target.path || target));
    const kind = target.kind || 'directory';
    if (kind === 'file') return statSignature(absolute);
    return directorySignature(absolute);
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    for (const target of this.targets) {
      try { this.signatures.set(target, this.signatureOf(target)); }
      catch (error) { this.logWarn(`local monitor unavailable for ${target.path || target}: ${error.message}`); }
    }
    this.timer = setInterval(() => this.poll(), this.intervalMs);
    this.timer.unref?.();
  }

  poll() {
    if (this.stopped) return;
    let changed = false;
    let changedTarget = null;
    for (const target of this.targets) {
      let signature;
      try { signature = this.signatureOf(target); } catch { continue; }
      if (signature !== this.signatures.get(target)) {
        this.signatures.set(target, signature);
        changed = true;
        changedTarget = target;
      }
    }
    if (changed) this.schedule(changedTarget);
  }

  schedule(target) {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.stopped) return;
      this.onChange({ path: target?.path || target || '' });
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    this.signatures.clear();
  }
}
