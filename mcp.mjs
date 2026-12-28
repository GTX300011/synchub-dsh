// Non-secret MCP server definitions, one SyncHub item per server. Secrets are
// deliberately never part of this snapshot: headers/env values must already be
// ${credential:REF} templates. Local-only fields (cwd, oauth, literal env/header
// values, platform-specific absolute command paths) make a server unsupported
// for sync instead of being silently dropped or leaked.
import path from 'node:path';
import { ItemSyncEngine } from './item_sync.mjs';

export const MCP_SYNC_KEY_PREFIX = 'synchub/mcp/';
export const MCP_MANAGER_ENTRY_ID = 'include:mcp-manager';
export const MCP_MANAGER_PACKAGE = '@deepseek-ai/dsh-mcp-manager';
const MCP_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const CREDENTIAL_TEMPLATE_RE = /\$\{credential:[^}]+\}/;
const ALLOWED_FIELDS = new Set([
  'transport', 'command', 'args', 'env', 'cwd', 'url', 'headers', 'enabled',
  'startupTimeoutMs', 'toolCallTimeoutMs', 'closeTimeoutMs', 'reconnect', 'toolLoading', 'oauth',
]);
const SECRET_QUERY_RE = /(?:^|[_-])(token|key|secret|password|passwd|auth|authorization|signature|sig)(?:$|[_-])/i;
const STDIO_FIELDS = new Set(['command', 'args', 'env', 'cwd']);
const HTTP_FIELDS = new Set(['url', 'headers']);

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (!plainObject(value)) return value;
  const output = {};
  for (const key of Object.keys(value).sort()) output[key] = sortDeep(value[key]);
  return output;
}

export function isValidMcpName(name) {
  return typeof name === 'string' && MCP_NAME_RE.test(name);
}

export function normalizeMcpNames(raw) {
  const input = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,\n]/);
  return [...new Set(input.map(value => typeof value === 'string' ? value.trim() : '').filter(isValidMcpName))];
}

export function findMcpInfo(editor) {
  if (!editor || typeof editor.configuration !== 'function') return null;
  try {
    return editor.configuration().find(item =>
      item?.entry?.options?.id === MCP_MANAGER_ENTRY_ID
      || item?.entry?.options?.name === MCP_MANAGER_PACKAGE) ?? null;
  } catch { return null; }
}

export function readEffectiveMcpConfig(info) {
  const inherited = plainObject(info?.inherited) ? info.inherited : {};
  const override = plainObject(info?.override) ? info.override : {};
  return { ...structuredClone(inherited), ...structuredClone(override) };
}

export function readMcpServers(editor) {
  const info = findMcpInfo(editor);
  if (!info) return {};
  const config = readEffectiveMcpConfig(info);
  return plainObject(config.servers) ? config.servers : {};
}

function validTemplateMap(map, field) {
  if (map === undefined || map === null) return { ok: true, value: undefined };
  if (!plainObject(map)) return { ok: false, reason: `${field} is not an object` };
  const output = {};
  for (const key of Object.keys(map).sort()) {
    const value = map[key];
    if (typeof value !== 'string') return { ok: false, reason: `${field}.${key} is not a string` };
    if (!CREDENTIAL_TEMPLATE_RE.test(value) || value.replace(/\$\{credential:[^}]+\}/g, '').includes('${')) {
      return { ok: false, reason: `${field}.${key} contains a literal value; values must reference \${credential:REF} templates` };
    }
    output[key] = value;
  }
  return { ok: true, value: Object.keys(output).length ? output : undefined };
}

/** Return a portable, non-secret definition, or a reason it must stay local. */
export function sanitizeMcpDefinition(name, entry) {
  if (!isValidMcpName(name)) return { ok: false, reason: 'invalid MCP server name' };
  if (!plainObject(entry)) return { ok: false, reason: 'MCP server entry is not an object' };
  for (const key of Object.keys(entry)) if (!ALLOWED_FIELDS.has(key)) return { ok: false, reason: `unsupported MCP field "${key}"` };
  if (entry.cwd !== undefined && entry.cwd !== null && entry.cwd !== '') return { ok: false, reason: 'cwd is device-specific and not synced' };
  if (entry.oauth !== undefined && entry.oauth !== null) return { ok: false, reason: 'OAuth configuration/grant is not synced' };
  const transport = entry.transport;
  if (transport !== 'stdio' && transport !== 'streamable-http') return { ok: false, reason: 'unsupported MCP transport' };
  const definition = { transport };
  if (transport === 'stdio') {
    for (const key of ['url', 'headers']) if (entry[key] !== undefined && entry[key] !== null) return { ok: false, reason: `${key} is not valid for stdio` };
    if (typeof entry.command !== 'string' || !entry.command.trim() || entry.command.includes('\0')) return { ok: false, reason: 'stdio command is missing' };
    if (path.isAbsolute(entry.command) || /^[A-Za-z]:[\\/]/.test(entry.command) || entry.command.startsWith('\\\\')) {
      return { ok: false, reason: 'absolute command paths are device-specific and not synced' };
    }
    definition.command = entry.command;
    if (entry.args !== undefined && entry.args !== null) {
      if (!Array.isArray(entry.args) || entry.args.length > 256 || entry.args.some(arg => typeof arg !== 'string' || arg.length > 8192 || arg.includes('\0'))) {
        return { ok: false, reason: 'args must be a bounded array of strings' };
      }
      definition.args = [...entry.args];
    }
    const env = validTemplateMap(entry.env, 'env');
    if (!env.ok) return { ok: false, reason: env.reason };
    if (env.value) definition.env = env.value;
  } else {
    for (const key of STDIO_FIELDS) if (entry[key] !== undefined && entry[key] !== null) return { ok: false, reason: `${key} is not valid for streamable-http` };
    if (typeof entry.url !== 'string' || !entry.url.trim()) return { ok: false, reason: 'streamable-http url is missing' };
    if (!entry.url.includes('${credential:')) {
      let parsed;
      try { parsed = new URL(entry.url); } catch { return { ok: false, reason: 'invalid streamable-http url' }; }
      if (!/^https?:$/.test(parsed.protocol)) return { ok: false, reason: 'unsupported streamable-http url protocol' };
      if (parsed.username || parsed.password) return { ok: false, reason: 'URL userinfo is a secret and not synced' };
      for (const [key, value] of parsed.searchParams) {
        if (value && SECRET_QUERY_RE.test(key) && !CREDENTIAL_TEMPLATE_RE.test(value)) {
          return { ok: false, reason: `URL query parameter "${key}" looks secret; move it to a \${credential:REF} header/url template` };
        }
      }
    }
    definition.url = entry.url;
    const headers = validTemplateMap(entry.headers, 'headers');
    if (!headers.ok) return { ok: false, reason: headers.reason };
    if (headers.value) definition.headers = headers.value;
  }
  for (const key of ['startupTimeoutMs', 'toolCallTimeoutMs', 'closeTimeoutMs']) {
    if (entry[key] !== undefined && entry[key] !== null) {
      if (typeof entry[key] !== 'number' || !Number.isFinite(entry[key])) return { ok: false, reason: `${key} is not a finite number` };
      definition[key] = entry[key];
    }
  }
  if (entry.toolLoading !== undefined && entry.toolLoading !== null) {
    if (!['eager', 'on-demand'].includes(entry.toolLoading)) return { ok: false, reason: 'unsupported toolLoading value' };
    definition.toolLoading = entry.toolLoading;
  }
  if (entry.reconnect !== undefined && entry.reconnect !== null) {
    if (!plainObject(entry.reconnect)) return { ok: false, reason: 'unsupported reconnect value' };
    definition.reconnect = structuredClone(entry.reconnect);
  }
  return { ok: true, definition: sortDeep(definition) };
}

export function mcpSnapshotText(name, definition) {
  const snapshot = sortDeep({ v: 1, name, definition });
  const text = JSON.stringify(snapshot);
  parseMcpSnapshotText(text);
  return text;
}

export function parseMcpSnapshotText(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 128 * 1024) throw new Error('MCP snapshot is too large or not text');
  let raw;
  try { raw = JSON.parse(text); } catch { throw new Error('MCP snapshot is not valid JSON'); }
  if (!plainObject(raw) || raw.v !== 1 || typeof raw.name !== 'string' || !MCP_NAME_RE.test(raw.name)
    || !plainObject(raw.definition)) throw new Error('invalid MCP snapshot header');
  for (const key of Object.keys(raw)) if (!['v', 'name', 'definition'].includes(key)) throw new Error(`unexpected MCP snapshot field: ${key}`);
  const checked = sanitizeMcpDefinition(raw.name, raw.definition);
  if (!checked.ok) throw new Error(`invalid MCP definition: ${checked.reason}`);
  return { name: raw.name, definition: checked.definition };
}

export function readLocalMcpSnapshot(editor, name) {
  if (!isValidMcpName(name)) return null;
  const info = findMcpInfo(editor);
  if (!info) return null;
  const config = readEffectiveMcpConfig(info);
  const servers = plainObject(config.servers) ? config.servers : {};
  if (!Object.prototype.hasOwnProperty.call(servers, name)) return null;
  const checked = sanitizeMcpDefinition(name, servers[name]);
  if (!checked.ok) {
    const error = new Error(`server "${name}" is local-only (${checked.reason})`);
    error.code = 'item_skip';
    throw error;
  }
  return { text: mcpSnapshotText(name, checked.definition) };
}

export async function applyMcpSnapshot(editor, name, text) {
  if (!isValidMcpName(name)) throw new Error('invalid MCP server name');
  const info = findMcpInfo(editor);
  if (!info) throw new Error('MCP manager entry is not available in this profile');
  const parsed = text === null || text === undefined ? null : parseMcpSnapshotText(text);
  if (parsed && parsed.name !== name) throw new Error('MCP snapshot name does not match the target');
  await editor.edit(info.entry, (current, inherited) => {
    const base = { ...(plainObject(inherited) ? structuredClone(inherited) : {}), ...(plainObject(current) ? structuredClone(current) : {}) };
    const servers = plainObject(base.servers) ? { ...base.servers } : {};
    if (parsed) {
      const previous = plainObject(servers[name]) ? servers[name] : null;
      // enabled is a per-device preference: keep it on updates and default new
      // remote servers to disabled until the user opts in locally.
      const enabled = previous && typeof previous.enabled === 'boolean' ? previous.enabled : false;
      servers[name] = { ...structuredClone(parsed.definition), enabled };
    } else {
      delete servers[name];
    }
    return { ...base, servers };
  });
}

export class McpSyncEngine extends ItemSyncEngine {
  constructor({ client, editor, allow, state, persist = () => {}, logger = console, syncLog = null, mutationIdFactory }) {
    if (!editor) throw new Error('McpSyncEngine needs a configEditor');
    super({
      client, items: normalizeMcpNames(allow), state, stateField: 'mcp', keyPrefix: MCP_SYNC_KEY_PREFIX,
      category: 'mcp', label: 'MCP', persist, logger, syncLog, mutationIdFactory,
      readLocal: async name => readLocalMcpSnapshot(editor, name),
      applyLocal: async (name, text) => applyMcpSnapshot(editor, name, text),
      validateRemote: text => { parseMcpSnapshotText(text); },
      mergeConflict: null,
    });
    this.editor = editor;
  }
}
