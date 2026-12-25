// Transient WebSocket outage helpers shared by the Host sync driver and the
// local sync-log store. A reconnectable transport blip is not a sync error.

export function isReconnectableSyncError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const message = String(error.message || error);
  if (error.status === 401 || ['token_revoked', 'token_rotated', 'unauthorized', 'forbidden'].includes(code)) return false;
  if (code === 'network_error' || code === 'connect_timeout') return true;
  return /WebSocket (?:disconnected|connect timed out|connect failed|is not connected|create failed)|reconnect failed|socket hang up|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|fetch failed/i.test(message);
}

// Old 0.8.x records marked every automatic reconnect as status=error. Normalize
// those local-only records when reloading so historical noise disappears from
// the "错误" counter and from the "仅失败" filter.
export function normalizeConnectionLogEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  if (entry.category === 'connection' && entry.action === '连接断开' && entry.status === 'error') {
    return {
      ...entry,
      type: 'info',
      status: 'info',
      action: '连接暂时中断',
      message: '网络或服务短暂波动，正在自动重连；恢复后继续同步',
    };
  }
  return entry;
}

export const CONNECTION_INTERRUPTED = Object.freeze({
  type: 'info',
  category: 'connection',
  action: '连接暂时中断',
  status: 'info',
  message: '网络或服务短暂波动，正在自动重连；恢复后继续同步',
});

export const CONNECTION_RESTORED = Object.freeze({
  type: 'info',
  category: 'connection',
  action: '实时连接已恢复',
  status: 'info',
  message: 'WebSocket 已重新连接，继续同步',
});

export const CONNECTION_READY = Object.freeze({
  type: 'info',
  category: 'connection',
  action: '实时连接已建立',
  status: 'info',
  message: 'WebSocket 已连接，开始接收远端变更事件',
});
