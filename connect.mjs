// FNS-style connection handshake for SyncHub: paste an authorization config
// (or enter a server URL + device token), verify its checksum locally, then
// confirm the domain, TLS session, instance identity, token and server proof.
import { createHash, timingSafeEqual } from 'node:crypto';

export const CONNECT_PRODUCT = 'synchub';
export const CONNECT_PROTOCOL = 1;
export const CONNECT_CONFIG_PREFIX = 'synchub-connect:';

export class ConnectionError extends Error {
  constructor(message, { code = 'connection_failed', stage = '', cause = undefined } = {}) {
    super(message);
    this.name = 'ConnectionError';
    this.code = code;
    this.stage = stage;
    this.cause = cause;
  }
}

export function canonicalJson(value) {
  const normalize = item => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.keys(item).sort().map(key => [key, normalize(item[key])]));
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

export function connectionChecksum(config) {
  const copy = { ...config };
  delete copy.checksum;
  return `sha256:${createHash('sha256').update(canonicalJson(copy), 'utf8').digest('hex')}`;
}

function invalid(message, code = 'invalid_config') {
  return new ConnectionError(message, { code, stage: 'config' });
}

export function normalizeServerUrl(input, { allowInsecureHttp = false } = {}) {
  if (typeof input !== 'string' || input.trim() === '') throw invalid('远端服务地址不能为空。', 'invalid_server');
  let url;
  try { url = new URL(input.trim()); } catch { throw invalid('远端服务地址不是有效的 URL。', 'invalid_server'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw invalid('远端服务地址必须使用 https://（本机调试可使用 http://127.0.0.1）。', 'invalid_server');
  if (url.username || url.password) throw invalid('远端服务地址不能包含用户名或密码。', 'invalid_server');
  if (url.search || url.hash) throw invalid('远端服务地址不能包含查询参数或片段。', 'invalid_server');
  if (url.pathname !== '/' && url.pathname !== '') throw invalid('远端服务地址必须是站点根地址，例如 https://sync.example.com。', 'invalid_server');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (url.protocol === 'http:' && !loopback && !allowInsecureHttp) {
    throw invalid('远端服务必须使用 HTTPS；明文 HTTP 只允许本机回环地址（开发时可用 --allow-insecure-http 显式放行）。', 'insecure_transport');
  }
  return `${url.protocol}//${url.host}`;
}

function normalizeConfig(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('授权配置必须是一个 JSON 对象。');
  if (raw.v !== 1 || raw.product !== CONNECT_PRODUCT) throw invalid('这不是 SyncHub 的授权配置。');
  if (raw.protocol !== CONNECT_PROTOCOL) throw invalid(`不支持的连接协议版本：${String(raw.protocol)}`, 'protocol_mismatch');
  if (typeof raw.checksum !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(raw.checksum)) throw invalid('授权配置缺少有效的 checksum。');
  if (typeof raw.token !== 'string' || !/^shk_[A-Za-z0-9_-]{16,}$/.test(raw.token)) throw invalid('授权配置中的设备令牌格式无效。');
  if (typeof raw.instance_id !== 'string' || !/^ins_[A-Za-z0-9._:-]{8,}$/.test(raw.instance_id)) throw invalid('授权配置中的实例 ID 无效。');
  if (typeof raw.device_id !== 'string' || !/^dev_[A-Za-z0-9._:-]{8,}$/.test(raw.device_id)) throw invalid('授权配置中的设备 ID 无效。');
  for (const key of ['instance_name', 'device_name']) {
    if (raw[key] !== undefined && (typeof raw[key] !== 'string' || raw[key].length === 0 || raw[key].length > 100)) {
      throw invalid(`授权配置中的 ${key} 无效。`);
    }
  }
  if (raw.workspace !== undefined && (typeof raw.workspace !== 'string' || raw.workspace.length > 128)) {
    throw invalid('授权配置中的 workspace 无效。');
  }
  const actual = connectionChecksum(raw);
  const expectedBuffer = Buffer.from(raw.checksum, 'utf8');
  const actualBuffer = Buffer.from(actual, 'utf8');
  if (expectedBuffer.length !== actualBuffer.length || !timingSafeEqual(expectedBuffer, actualBuffer)) {
    throw invalid('授权配置校验和不匹配：内容可能复制不完整、被修改或混用了其他设备的令牌。', 'checksum_mismatch');
  }
  return {
    v: 1,
    product: CONNECT_PRODUCT,
    protocol: CONNECT_PROTOCOL,
    server: normalizeServerUrl(raw.server, options),
    instanceId: raw.instance_id,
    instanceName: typeof raw.instance_name === 'string' ? raw.instance_name : '',
    deviceId: raw.device_id,
    deviceName: typeof raw.device_name === 'string' ? raw.device_name : '',
    workspace: typeof raw.workspace === 'string' ? raw.workspace : '',
    token: raw.token,
    checksum: raw.checksum,
  };
}

// Accepts the JSON printed by the admin console, optionally wrapped as
// "synchub-connect:<base64url(JSON)>", and verifies its checksum before use.
export function parseAuthorizationConfig(input, options = {}) {
  if (input && typeof input === 'object') return normalizeConfig(input, options);
  if (typeof input !== 'string' || input.trim() === '') throw invalid('请粘贴服务端授权配置。');
  let text = input.trim();
  if (text.startsWith(CONNECT_CONFIG_PREFIX)) {
    try {
      text = Buffer.from(text.slice(CONNECT_CONFIG_PREFIX.length), 'base64url').toString('utf8');
    } catch {
      throw invalid('授权配置不是有效的 synchub-connect 编码。');
    }
  }
  let raw;
  try { raw = JSON.parse(text); } catch { throw invalid('授权配置不是有效的 JSON，请确认完整复制。'); }
  return normalizeConfig(raw, options);
}

function errorCodeFromCause(error) {
  const code = error?.cause?.code || error?.code || '';
  if (error?.name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT' || code === 'CONNECT_TIMEOUT') {
    return ['timeout', '连接超时，请检查域名解析、服务器防火墙与反向代理。'];
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return ['dns_error', `域名解析失败（${code}），请检查 DNS 记录与域名拼写。`];
  if (code === 'ECONNREFUSED') return ['connection_refused', '目标端口拒绝连接，请确认服务已启动且反向代理已监听 443 端口。'];
  if (code === 'ECONNRESET') return ['connection_reset', '连接被重置，请检查 TLS 配置或反向代理。'];
  if (/CERT|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|DEPTH_ZERO/i.test(code) || /certificate|TLS/i.test(error?.message || '')) {
    return ['tls_error', `TLS 证书校验失败（${code || 'certificate error'}），请检查证书、域名匹配和系统时间。`];
  }
  return ['network_error', `无法连接远端服务${code ? `（${code}）` : ''}，请检查域名、网络与 TLS 配置。`];
}

async function fetchJson({ fetchImpl, url, headers = {}, timeoutMs, stage, signal }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    response = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
    signal?.removeEventListener('abort', onAbort);
  } catch (error) {
    const [code, message] = errorCodeFromCause(error);
    throw new ConnectionError(message, { code, stage, cause: error });
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* reported below */ }
  return { status: response.status, ok: response.ok, data, text };
}

export async function verifyConnection({
  config, configText, serverUrl, token, fetchImpl = globalThis.fetch,
  timeoutMs = 10_000, allowInsecureHttp = false, signal, now = () => Date.now(),
} = {}) {
  if (typeof fetchImpl !== 'function') throw new ConnectionError('当前运行环境没有 fetch。', { code: 'unsupported_runtime', stage: 'config' });
  let expected = null;
  if (config !== undefined || configText !== undefined) {
    expected = parseAuthorizationConfig(configText ?? config, { allowInsecureHttp });
  } else {
    serverUrl = normalizeServerUrl(serverUrl, { allowInsecureHttp });
    if (typeof token !== 'string' || token.trim() === '') throw invalid('请输入远端授权令牌。', 'missing_token');
    token = token.trim();
    if (!/^shk_[A-Za-z0-9_-]{16,}$/.test(token)) throw invalid('远端授权令牌格式无效，应使用 SyncHub 设备令牌（shk_…）。', 'invalid_token');
  }
  const base = expected?.server ?? serverUrl;
  const bearer = expected?.token ?? token;

  // 1) Public identity: domain reachable, SyncHub product, protocol version.
  const info = await fetchJson({
    fetchImpl, url: `${base}/v1/connect/info`, timeoutMs, stage: 'info', signal,
  });
  if (!info.ok) {
    if (info.status === 404) throw new ConnectionError('远端地址不是 SyncHub 服务（连接信息接口不存在）。', { code: 'incompatible_server', stage: 'info' });
    throw new ConnectionError(`远端服务未就绪（HTTP ${info.status}）。`, { code: 'server_error', stage: 'info' });
  }
  if (!info.data || info.data.product !== CONNECT_PRODUCT) throw new ConnectionError('远端服务不是 SyncHub。', { code: 'incompatible_server', stage: 'info' });
  if (info.data.protocol !== CONNECT_PROTOCOL) {
    throw new ConnectionError(`同步协议版本不匹配：客户端 ${CONNECT_PROTOCOL}，服务端 ${String(info.data.protocol)}。`, { code: 'protocol_mismatch', stage: 'info' });
  }
  if (typeof info.data.instance_id !== 'string' || !info.data.instance_id) throw new ConnectionError('远端服务没有返回实例身份。', { code: 'invalid_response', stage: 'info' });
  if (expected && info.data.instance_id !== expected.instanceId) {
    throw new ConnectionError('实例校验失败：该域名上的 SyncHub 实例与授权配置不一致（可能数据库已更换或地址填错）。', { code: 'instance_mismatch', stage: 'info' });
  }

  // 2) Authenticated handshake: token validity, device identity, server proof.
  const auth = await fetchJson({
    fetchImpl, url: `${base}/v1/connect`, headers: { Authorization: `Bearer ${bearer}` },
    timeoutMs, stage: 'auth', signal,
  });
  if (auth.status === 401 || auth.status === 403) {
    throw new ConnectionError('远端授权令牌无效、已吊销，或不属于 SyncHub 设备令牌。', { code: 'unauthorized', stage: 'auth' });
  }
  if (!auth.ok) throw new ConnectionError(`远端服务验证失败（HTTP ${auth.status}）。`, { code: 'server_error', stage: 'auth' });
  const proofData = auth.data;
  if (!proofData || proofData.ok !== true || proofData.product !== CONNECT_PRODUCT || proofData.protocol !== CONNECT_PROTOCOL
    || !proofData.device || typeof proofData.device.id !== 'string' || !proofData.instance) {
    throw new ConnectionError('远端服务返回了无法识别的验证响应。', { code: 'invalid_response', stage: 'auth' });
  }
  if (proofData.instance.id !== info.data.instance_id) {
    throw new ConnectionError('服务端实例身份在验证过程中发生变化，请重试。', { code: 'instance_mismatch', stage: 'auth' });
  }
  if (expected && proofData.device.id !== expected.deviceId) {
    throw new ConnectionError('设备校验失败：该令牌属于另一台设备，与授权配置中的设备 ID 不一致。', { code: 'device_mismatch', stage: 'auth' });
  }
  const expectedProof = connectionChecksum({
    product: CONNECT_PRODUCT, protocol: CONNECT_PROTOCOL, instance_id: proofData.instance.id,
    device_id: proofData.device.id, device_name: proofData.device.name,
  });
  const actualProof = Buffer.from(String(proofData.proof ?? ''), 'utf8');
  const wantedProof = Buffer.from(expectedProof, 'utf8');
  if (actualProof.length !== wantedProof.length || !timingSafeEqual(actualProof, wantedProof)) {
    throw new ConnectionError('服务端验证摘要不匹配，响应可能损坏或被篡改。', { code: 'verification_failed', stage: 'auth' });
  }

  return {
    ok: true,
    server: base,
    protocol: CONNECT_PROTOCOL,
    instance: {
      id: proofData.instance.id,
      name: proofData.instance.name || info.data.instance_name || 'SyncHub',
    },
    device: { id: proofData.device.id, name: proofData.device.name || expected?.deviceName || '' },
    workspace: expected?.workspace || '',
    checksum: expected?.checksum ?? null,
    verifiedAt: new Date(now()).toISOString(),
  };
}
