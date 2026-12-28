// SyncHub DSH Host bundle entry.
//
// It runs inside the active DSH profile, reads raw config overrides through
// ConfigEditor, and applies remote overrides through ConfigEditor.edit().
// There is no direct YAML rewriting here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SyncHubClient } from './client.mjs';
import { SyncLogStore } from './sync_log.mjs';
import { parseAuthorizationConfig, verifyConnection } from './connect.mjs';
import { ControlServer } from './control.mjs';
import { FolderSyncEngine } from './folders.mjs';
import { LocalWatcher } from './watch.mjs';
import {
  CONNECTION_INTERRUPTED, CONNECTION_READY, CONNECTION_RESTORED, isReconnectableSyncError,
} from './connection.mjs';
import { SkillSyncEngine, defaultSkillRoots, findLocalSkill, isValidSkillName, normalizeSkillNames } from './skills.mjs';
import { McpSyncEngine, findMcpInfo, isValidMcpName, normalizeMcpNames, readMcpServers } from './mcp.mjs';
import { PluginSyncEngine, allowedBundleName, isPortableSource } from './plugins.mjs';
import { CredentialsSyncEngine } from './secrets.mjs';
import { PLUGIN_ENTRY_ID, StateStore, SyncEngine, readLocalEntryState } from './sync.mjs';

export const name = 'synchub-dsh';
export const inject = ['configEditor'];

function logError(logger, message) {
  try {
    if (typeof logger?.warn === 'function') logger.warn(`[synchub] ${message}`);
    else if (typeof logger?.error === 'function') logger.error(`[synchub] ${message}`);
    else console.error(`[synchub] ${message}`);
  } catch { /* ignore */ }
}

function logInfo(logger, message) {
  try {
    if (typeof logger?.info === 'function') logger.info(`[synchub] ${message}`);
    else if (typeof logger?.log === 'function') logger.log(`[synchub] ${message}`);
    else console.log(`[synchub] ${message}`);
  } catch { /* ignore */ }
}

function safeProfileName(name) {
  return String(name || 'default').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'default';
}

function readPluginConfig(raw) {
  const rawObject = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { allow: raw };
  const listed = Array.isArray(rawObject.allow) ? rawObject.allow : [];
  const allow = [...new Set(listed.filter(name => typeof name === 'string').map(name => name.trim())
    .filter(name => name.length > 0 && allowedBundleName(name)))];
  // Auto-install is the default convenience mode: when enabled, all installed
  // portable third-party plugins are managed and remote missing plugins are
  // installed from the synced manifest. It can be explicitly turned off.
  const autoInstall = rawObject.autoInstall !== false;
  const enabled = rawObject.enabled === undefined ? (allow.length > 0 || autoInstall) : rawObject.enabled === true;
  if (!enabled) return { enabled: false, allow: [], autoInstall };
  return {
    enabled: true,
    allow,
    autoInstall,
  };
}

function normalizeOptionalFeature(raw, fallback, normalizeNames) {
  const base = fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : {};
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: source.enabled === true,
    allow: normalizeNames(source.allow !== undefined ? source.allow : base.allow),
  };
}

function normalizeSkillsConfig(raw, fallback) {
  return normalizeOptionalFeature(raw, fallback, normalizeSkillNames);
}

function normalizeMcpConfig(raw, fallback) {
  return normalizeOptionalFeature(raw, fallback, normalizeMcpNames);
}

function normalizeEntries(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[,\n]/);
  return [...new Set(list.map(item => typeof item === 'string' ? item.trim() : '').filter(Boolean))];
}

const ENTRY_LABELS = {
  'agent-default-model': '默认模型',
  'ui-chat': '对话界面',
  'ui-settings': '设置页面',
  'ui-settings-account': '账号与引导',
  'agent-preset-registry': 'Agent 预设',
  'opencode-go': 'OpenCode Go',
  'ui-cua': '电脑操作',
  'llm-pi-ai': '自定义模型提供方',
};

const SYSTEM_ENTRY_IDS = [
  'agent-default-model', 'ui-chat', 'ui-settings', 'ui-settings-account',
  'agent-preset-registry', 'llm-pi-ai', 'ui-cua',
];
// Config entries owned by known third-party plugins. The authoritative owner
// is `entry.options.name` from editor.configuration(); this fallback keeps the
// classification stable even if the plugin is temporarily unavailable.
const PLUGIN_CONFIG_OWNERS = {
  'opencode-go': 'dsh-opencode-go',
};

function normalizeCredentials(raw, fallback) {
  const base = fallback && typeof fallback === 'object' ? fallback : {};
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { enabled: raw === true };
  const pathValue = typeof source.path === 'string' ? source.path.trim() : (typeof base.path === 'string' ? base.path : '');
  const passphraseEnv = typeof source.passphraseEnv === 'string' && source.passphraseEnv.trim()
    ? source.passphraseEnv.trim()
    : (typeof base.passphraseEnv === 'string' && base.passphraseEnv.trim() ? base.passphraseEnv.trim() : 'SYNCHUB_CREDENTIALS_PASSPHRASE');
  // The passphrase may come from the process environment (preferred) or from
  // the local settings panel. It is never returned by status/catalog and never
  // synced; only a boolean "is set" leaves the host. An empty passphrase from
  // the UI means "keep the existing one"; null/clearPassphrase clears it.
  let passphrase = typeof base.passphrase === 'string' ? base.passphrase : '';
  if (Object.prototype.hasOwnProperty.call(source, 'passphrase')) {
    if (source.passphrase === null) passphrase = '';
    else if (typeof source.passphrase === 'string' && source.passphrase.length > 0) passphrase = source.passphrase;
  }
  if (source.clearPassphrase === true && !(typeof source.passphrase === 'string' && source.passphrase.length > 0)) passphrase = '';
  return { enabled: source.enabled === true, path: pathValue, passphraseEnv, passphrase };
}

function passphraseAvailability(credentials) {
  const envName = credentials?.passphraseEnv || 'SYNCHUB_CREDENTIALS_PASSPHRASE';
  if (process.env[envName]) return { passphraseSet: true, passphraseSource: 'env', passphraseEnv: envName };
  if (typeof credentials?.passphrase === 'string' && credentials.passphrase.length > 0) {
    return { passphraseSet: true, passphraseSource: 'panel', passphraseEnv: envName };
  }
  return { passphraseSet: false, passphraseSource: 'none', passphraseEnv: envName };
}

function publicCredentials(credentials) {
  return {
    enabled: credentials?.enabled === true,
    path: typeof credentials?.path === 'string' ? credentials.path : '',
    ...passphraseAvailability(credentials),
  };
}

function sanitizeFolderName(value, fallback) {
  const candidate = typeof value === 'string' && value.trim() ? value.trim() : fallback;
  const cleaned = String(candidate || '').replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').slice(0, 80);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'folder';
}

function normalizeFolders(raw, { strict = true } = {}) {
  const list = Array.isArray(raw) ? raw : [];
  const output = [];
  const used = new Set();
  for (const item of list) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    let resolved;
    try {
      resolved = fs.realpathSync(path.resolve(rawPath.trim()));
      if (!fs.statSync(resolved).isDirectory()) throw new Error('not a directory');
    } catch (error) {
      if (strict) throw Object.assign(new Error(`文件夹不可用：${rawPath.trim()} (${error.message})`), { code: 'folder_unavailable' });
      continue;
    }
    if (path.dirname(resolved) === resolved) {
      if (strict) throw Object.assign(new Error('不能选择磁盘根目录作为同步文件夹'), { code: 'folder_root_forbidden' });
      continue;
    }
    const baseName = path.basename(resolved);
    if (['state', 'sessions', 'attachments', 'node_modules', 'dsh-runtimes', 'electron-user-data'].includes(baseName)) {
      if (strict) throw Object.assign(new Error(`不支持同步该目录：${resolved}`), { code: 'folder_forbidden' });
      continue;
    }
    let name = sanitizeFolderName(item?.name, baseName);
    let unique = name;
    let suffix = 2;
    while (used.has(unique)) unique = `${name}-${suffix++}`;
    used.add(unique);
    output.push({ name: unique, path: resolved });
  }
  return output;
}

function installedPortablePluginNames(profileDir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
    const dependencies = manifest.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {};
    return Object.entries(dependencies)
      .filter(([name, spec]) => allowedBundleName(name) && isPortableSource(String(spec)))
      .map(([name]) => name);
  } catch { return []; }
}

function writePrivateJSON(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console;
  const profileContext = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined;
  const profileName = profileContext?.name ?? process.env.DSH_PROFILE ?? 'profile';
  const dshHome = profileContext?.home ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const stateDir = path.join(dshHome, 'state', 'synchub');
  const stateFile = path.join(stateDir, `dsh-${safeProfileName(profileName)}.json`);
  const panelFile = path.join(stateDir, `panel-${safeProfileName(profileName)}.json`);
  const tokenEnv = typeof config.tokenEnv === 'string' && config.tokenEnv.trim()
    ? config.tokenEnv.trim() : 'SYNCHUB_DSH_TOKEN';
  const intervalMs = Number(config.intervalMs) || 2000;
  const syncLog = new SyncLogStore({ filePath: path.join(stateDir, `sync-log-${safeProfileName(profileName)}.jsonl`) });
  const timeoutMs = Math.max(1000, Number(config.timeoutMs) || 15_000);
  const selfEntryId = ctx.fiber?.entry?.options?.id ?? PLUGIN_ENTRY_ID;
  const editor = ctx.configEditor ?? ctx.get?.('configEditor');
  const profileDir = path.join(dshHome, 'profiles', safeProfileName(profileName));

  function entryOwnerMap() {
    const owners = { ...PLUGIN_CONFIG_OWNERS };
    let configuration = [];
    try { configuration = typeof editor?.configuration === 'function' ? editor.configuration() : []; } catch { /* keep fallbacks */ }
    for (const info of configuration) {
      const id = info?.entry?.options?.id;
      const owner = info?.entry?.options?.name;
      if (id && owner) owners[id] = owner;
    }
    return owners;
  }

  function isOfficialOwner(owner) {
    return typeof owner === 'string' && owner.startsWith('@deepseek-ai/');
  }

  function systemEntriesOnly(entries) {
    const owners = entryOwnerMap();
    return [...new Set((Array.isArray(entries) ? entries : []).filter(id => {
      const owner = owners[id];
      return !owner || isOfficialOwner(owner);
    }))];
  }

  function effectivePluginNames(settings) {
    const pluginConfig = readPluginConfig(settings?.plugins);
    if (!pluginConfig.enabled) return [];
    if (pluginConfig.autoInstall) {
      return [...new Set([...installedPortablePluginNames(profileDir), ...pluginConfig.allow])];
    }
    return pluginConfig.allow;
  }

  function effectiveEntriesFor(settings) {
    const owners = entryOwnerMap();
    const system = (settings?.entries ?? []).filter(id => {
      const owner = owners[id];
      return !owner || isOfficialOwner(owner);
    });
    const selectedPlugins = new Set(effectivePluginNames(settings));
    if (selectedPlugins.size === 0) return [...new Set(system)];
    const extras = [];
    let configuration = [];
    try { configuration = typeof editor?.configuration === 'function' ? editor.configuration() : []; } catch { /* none */ }
    for (const info of configuration) {
      const id = info?.entry?.options?.id;
      if (!id || id === selfEntryId || system.includes(id)) continue;
      const owner = owners[id];
      if (!owner || isOfficialOwner(owner) || !selectedPlugins.has(owner)) continue;
      let present = false;
      try { present = readLocalEntryState(info)?.present === true; } catch { /* ignore */ }
      if (present) extras.push(id);
    }
    return [...new Set([...system, ...extras])];
  }

  function readPanelSettings() {
    try {
      const parsed = JSON.parse(fs.readFileSync(panelFile, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch { return {}; }
  }

  const initialPanel = readPanelSettings();
  const configSettings = {
    serverUrl: typeof config.serverUrl === 'string' ? config.serverUrl.trim() : '',
    workspace: typeof config.workspace === 'string' ? config.workspace.trim() : '',
    entries: normalizeEntries(config.entries),
  };
  const configuredPlugins = readPluginConfig(config.plugins);
  const configuredSkills = normalizeSkillsConfig(config.skills, {});
  const configuredMcp = normalizeMcpConfig(config.mcp, {});
  let defaultPlugins = configuredPlugins;
  if (!defaultPlugins.enabled && defaultPlugins.allow.length === 0) {
    const installed = installedPortablePluginNames(profileDir);
    if (installed.length > 0) defaultPlugins = { enabled: true, allow: installed };
  }
  const defaultCredentials = normalizeCredentials(config.credentials, {});
  let initialFolders = [];
  try {
    initialFolders = initialPanel.folders !== undefined
      ? normalizeFolders(initialPanel.folders, { strict: false })
      : normalizeFolders(config.folders, { strict: false });
  } catch { initialFolders = []; }
  let current = {
    serverUrl: typeof initialPanel.serverUrl === 'string' ? initialPanel.serverUrl.trim() : configSettings.serverUrl,
    workspace: typeof initialPanel.workspace === 'string' ? initialPanel.workspace.trim() : configSettings.workspace,
    entries: Array.isArray(initialPanel.entries) ? normalizeEntries(initialPanel.entries) : configSettings.entries,
    token: typeof initialPanel.token === 'string' ? initialPanel.token : '',
    plugins: initialPanel.plugins !== undefined ? readPluginConfig(initialPanel.plugins) : defaultPlugins,
    credentials: initialPanel.credentials !== undefined
      ? normalizeCredentials(initialPanel.credentials, defaultCredentials) : defaultCredentials,
    folders: initialFolders,
    watch: initialPanel.watch !== false,
    skills: initialPanel.skills !== undefined ? normalizeSkillsConfig(initialPanel.skills, configuredSkills) : configuredSkills,
    mcp: initialPanel.mcp !== undefined ? normalizeMcpConfig(initialPanel.mcp, configuredMcp) : configuredMcp,
  };
  // Older panel files stored plugin-owned config entries (for example
  // opencode-go) in the flat entries list. Keep only DSH system entries there;
  // plugin entries are derived from the selected plugins at runtime.
  current.entries = systemEntriesOnly(current.entries);
  if (!current.token) current.token = process.env[tokenEnv] || '';

  let stack = null;
  function stopStack() {
    if (!stack) return;
    const old = stack;
    stack = null;
    old.engine.stop();
    old.pluginEngine?.stop();
    old.skillEngine?.stop();
    old.mcpEngine?.stop();
    old.credentialsEngine?.stop();
    old.folderEngine?.stop();
    old.watcher?.stop();
    old.stopDriver?.();
    old.client?.close();
  }

  function startStack(settings) {
    if (!editor) return null;
    const pluginConfig = readPluginConfig(settings.plugins);
    const skillsConfig = normalizeSkillsConfig(settings.skills, {});
    const mcpConfig = normalizeMcpConfig(settings.mcp, {});
    const effectiveEntries = effectiveEntriesFor(settings);
    const managedPlugins = effectivePluginNames(settings);
    const hasWork = effectiveEntries.length > 0 || pluginConfig.enabled
      || settings.credentials?.enabled === true || (settings.folders?.length || 0) > 0
      || (skillsConfig.enabled && skillsConfig.allow.length > 0)
      || (mcpConfig.enabled && mcpConfig.allow.length > 0);
    if (!settings.serverUrl || !settings.workspace || !hasWork) {
      logError(logger, 'not started: configure serverUrl, workspace and at least one sync item');
      return null;
    }
    if (!settings.token) {
      logError(logger, `not started: set the ${tokenEnv} environment variable or save a token in the SyncHub settings panel`);
      return null;
    }
    let stateStore;
    let state;
    try {
      stateStore = new StateStore({ filePath: stateFile, identity: {
        serverUrl: settings.serverUrl, workspace: settings.workspace, profile: profileName,
      } });
      state = stateStore.load();
    } catch (error) {
      logError(logger, `not started: ${error.message}`);
      return null;
    }
    const client = new SyncHubClient({
      serverUrl: settings.serverUrl, token: settings.token, workspace: settings.workspace, timeoutMs, syncLog,
    });
    const engine = new SyncEngine({
      client, editor, entries: effectiveEntries, stateStore, state, selfEntryId, logger, intervalMs, eventDriven: true, syncLog,
    });
    let pluginEngine = null;
    if (pluginConfig.enabled) {
      const pluginManager = typeof ctx.get === 'function' ? ctx.get('pluginManager') : undefined;
      const usable = managedPlugins.filter(allowedBundleName);
      if (!pluginManager) logError(logger, 'plugin sync skipped: the DSH pluginManager service is unavailable in this profile');
      else if (usable.length === 0 && !pluginConfig.autoInstall) logError(logger, 'plugin sync skipped: plugins.enabled is true but plugins.allow has no valid third-party bundle names');
      else {
        pluginEngine = new PluginSyncEngine({
          pluginManager, client, allow: usable, autoInstall: pluginConfig.autoInstall,
          state, persist: () => stateStore.save(state), logger, intervalMs, eventDriven: true,
        });
        logInfo(logger, `plugin sync enabled for ${usable.length} bundle(s)${pluginConfig.autoInstall ? ' with remote auto-install' : ''}`);
      }
    }
    let credentialsEngine = null;
    const credentialsConfig = settings.credentials && typeof settings.credentials === 'object' && settings.credentials.enabled === true
      ? settings.credentials : null;
    let credentialsPath = '';
    if (credentialsConfig) {
      const passphraseEnv = typeof credentialsConfig.passphraseEnv === 'string' && credentialsConfig.passphraseEnv.trim()
        ? credentialsConfig.passphraseEnv.trim() : 'SYNCHUB_CREDENTIALS_PASSPHRASE';
      const envPassphrase = process.env[passphraseEnv];
      const panelPassphrase = typeof credentialsConfig.passphrase === 'string' ? credentialsConfig.passphrase : '';
      const passphrase = envPassphrase || panelPassphrase;
      const configuredPath = typeof credentialsConfig.path === 'string' ? credentialsConfig.path.trim() : '';
      credentialsPath = configuredPath
        ? (path.isAbsolute(configuredPath) ? configuredPath : path.resolve(dshHome, configuredPath))
        : path.join(dshHome, '.credentials.yaml');
      if (!passphrase) logError(logger, `credential sync skipped: enter the shared end-to-end passphrase in Settings → SyncHub or set the ${passphraseEnv} environment variable`);
      else {
        credentialsEngine = new CredentialsSyncEngine({
          client, passphrase, filePath: credentialsPath, state,
          persist: () => stateStore.save(state), logger, intervalMs, eventDriven: true,
        });
        logInfo(logger, `encrypted credential sync enabled for ${credentialsPath} (passphrase source: ${envPassphrase ? 'environment' : 'local panel'})`);
      }
    }
    let folderEngine = null;
    if (Array.isArray(settings.folders) && settings.folders.length > 0) {
      folderEngine = new FolderSyncEngine({
        client, folders: settings.folders, state, persist: () => stateStore.save(state), logger, syncLog,
      });
      logInfo(logger, `folder sync enabled for ${settings.folders.length} folder(s)`);
    }
    const agentsHome = process.env.DSH_AGENTS_HOME || path.join(os.homedir(), '.agents');
    let skillEngine = null;
    if (skillsConfig.enabled && skillsConfig.allow.length > 0) {
      skillEngine = new SkillSyncEngine({
        client, allow: skillsConfig.allow, state, persist: () => stateStore.save(state), logger, syncLog,
        roots: defaultSkillRoots({ dshHome, agentsHome }),
      });
      logInfo(logger, `skill sync enabled for ${skillsConfig.allow.length} allowlisted user skill(s)`);
    }
    let mcpEngine = null;
    if (mcpConfig.enabled && mcpConfig.allow.length > 0) {
      if (!findMcpInfo(editor)) logError(logger, 'MCP sync skipped: the DSH mcp-manager entry is unavailable in this profile');
      else {
        mcpEngine = new McpSyncEngine({
          client, editor, allow: mcpConfig.allow, state, persist: () => stateStore.save(state), logger, syncLog,
        });
        logInfo(logger, `MCP definition sync enabled for ${mcpConfig.allow.length} allowlisted server(s); literal secrets/local-only fields stay local`);
      }
    }
    engine.start();
    pluginEngine?.start();
    skillEngine?.start();
    mcpEngine?.start();
    credentialsEngine?.start();
    folderEngine?.start();
    const engines = [
      ['config', engine], ['plugins', pluginEngine], ['credentials', credentialsEngine], ['folders', folderEngine],
      ['skills', skillEngine], ['mcp', mcpEngine],
    ].filter(([, item]) => Boolean(item));
    let stopped = false;
    let syncing = false;
    let syncAgain = false;
    let startupNotified = false;
    const runSync = reason => {
      if (stopped) return;
      if (syncing) { syncAgain = true; return; }
      syncing = true;
      // FNS-style startup notice only: reconnect/event-driven runs update the
      // log silently so auto-deploys and bursts cannot stack toasts.
      const notify = reason === 'ready' && !startupNotified;
      if (notify) startupNotified = true;
      const run = syncLog.startRun({ reason, notify });
      (async () => {
        let failures = 0;
        let transient = 0;
        do {
          syncAgain = false;
          for (const [label, item] of engines) {
            try { await item.tick(); } catch (error) {
              if (stopped) break;
              if (isReconnectableSyncError(error)) {
                transient += 1;
                logInfo(logger, `${label} sync deferred while WebSocket reconnects: ${error?.message ?? String(error)}`);
                continue;
              }
              failures += 1;
              logError(logger, `${label} sync tick failed after ${reason}: ${error?.message ?? String(error)}`);
              const errorCategory = ['plugins', 'credentials', 'folders', 'skills', 'mcp'].includes(label) ? label : 'config';
              const errorLabel = label === 'plugins' ? '插件' : label === 'credentials' ? '凭据' : label === 'folders' ? '文件夹' : label === 'skills' ? '技能' : label === 'mcp' ? 'MCP' : '配置';
              syncLog.record({
                type: 'error', category: errorCategory, action: `${errorLabel}同步失败`,
                status: 'error', message: error?.message ?? String(error),
              });
            }
          }
        } while (syncAgain && !stopped);
        if (!stopped && transient > 0 && failures === 0) syncLog.activeRun = null;
        else if (!stopped) syncLog.finishRun({ failures, reason });
        else syncLog.activeRun = null;
      })().finally(() => {
        syncing = false;
        if (syncAgain && !stopped) runSync('queued');
      });
    };
    const stopEvents = client.onEvent(event => {
      if (event?.type === 'ready') runSync('ready');
      else if (event?.type === 'change' || event?.type === 'conflict' || event?.type === 'conflict_resolved') runSync(event.type);
    });
    let connectionInterrupted = false;
    const stopStatus = client.onStatus(status => {
      if (status.state === 'fatal') {
        connectionInterrupted = false;
        logError(logger, `sync connection stopped: ${status.error?.message ?? 'authentication failed'}`);
        syncLog.record({ type: 'error', category: 'connection', action: '连接已停止', status: 'error', message: status.error?.message ?? 'authentication failed' });
      }
      else if (status.state === 'ready') {
        const restored = connectionInterrupted || status.reconnected === true;
        connectionInterrupted = false;
        logInfo(logger, `WebSocket sync connected${restored ? ' again' : ''}`);
        syncLog.record(restored ? CONNECTION_RESTORED : CONNECTION_READY);
      } else if (status.state === 'disconnected') {
        // The transport emits one disconnected event per failed attempt. Only
        // the first transition of an outage becomes a neutral info record.
        if (!connectionInterrupted) {
          connectionInterrupted = true;
          logInfo(logger, 'WebSocket sync interrupted; waiting for automatic reconnect');
          syncLog.record(CONNECTION_INTERRUPTED);
        }
      }
    });
    const stopDriver = () => {
      stopped = true;
      stopEvents();
      stopStatus();
    };
    let watcher = null;
    if (settings.watch !== false) {
      const targets = [
        { kind: 'file', path: path.join(profileDir, 'package.json') },
        { kind: 'file', path: path.join(profileDir, 'cordis.patch.yml') },
      ];
      if (credentialsEngine && credentialsPath) targets.push({ kind: 'file', path: credentialsPath });
      for (const folder of settings.folders ?? []) targets.push({ kind: 'directory', path: folder.path });
      for (const root of skillEngine?.roots ?? []) {
        if (fs.existsSync(root)) targets.push({ kind: 'directory', path: root });
      }
      watcher = new LocalWatcher({ targets, debounceMs: 800, onChange: () => runSync('local'), logger });
      watcher.start();
    }
    client.connect().catch(error => logError(logger, `WebSocket connection failed [${error?.code ?? 'network_error'}]: ${error?.message ?? String(error)}`));
    logInfo(logger, `syncing ${engine.entries.length} allowlisted entr${engine.entries.length === 1 ? 'y' : 'ies'}, ${pluginEngine ? pluginConfig.allow.length : 0} plugin(s), ${folderEngine ? settings.folders.length : 0} folder(s), ${skillEngine ? skillsConfig.allow.length : 0} skill(s), ${mcpEngine ? mcpConfig.allow.length : 0} MCP server(s) in workspace ${settings.workspace} over WebSocket`);
    verifyConnection({ serverUrl: settings.serverUrl, token: settings.token, timeoutMs })
      .then(result => logInfo(logger, `connected · ${result.instance.name} / ${result.device.name} (${result.device.id}) · ${result.server}`))
      .catch(error => logError(logger, `connection verification failed [${error?.code ?? 'connection_failed'}]: ${error?.message ?? String(error)}`));
    return { engine, pluginEngine, skillEngine, mcpEngine, credentialsEngine, folderEngine, watcher, client, stopDriver };
  }

  function applyRuntime(settings, save) {
    stopStack();
    current = settings;
    if (save) {
      try { writePrivateJSON(panelFile, settings); } catch (error) { logError(logger, `cannot save panel settings: ${error.message}`); }
    }
    stack = startStack(settings);
  }

  applyRuntime(current, false);

  async function connectionStatus() {
    const base = {
      product: 'synchub-dsh', serverUrl: current.serverUrl, workspace: current.workspace,
      entries: systemEntriesOnly(current.entries), hasToken: Boolean(current.token),
      tokenSource: current.token === process.env[tokenEnv] ? 'env' : current.token ? 'panel' : 'none',
      plugins: current.plugins, credentials: publicCredentials(current.credentials),
      folders: current.folders, watch: current.watch, skills: current.skills, mcp: current.mcp,
    };
    if (!current.serverUrl || !current.token) return { ...base, connected: false, error: '缺少服务器地址或设备令牌' };
    try {
      const verified = await verifyConnection({ serverUrl: current.serverUrl, token: current.token, timeoutMs: Math.min(timeoutMs, 8000) });
      return { ...base, connected: true, instance: verified.instance, device: verified.device };
    } catch (error) {
      return { ...base, connected: false, error: error?.message ?? String(error), errorCode: error?.code ?? 'connection_failed' };
    }
  }

  async function resolveCandidate(body = {}) {
    let serverUrl = current.serverUrl;
    let token = current.token;
    let workspace = typeof body.workspace === 'string' ? body.workspace.trim() : current.workspace;
    let configText;
    if (typeof body.configText === 'string' && body.configText.trim()) {
      configText = body.configText.trim();
      const parsed = parseAuthorizationConfig(configText);
      serverUrl = parsed.server;
      token = parsed.token;
      workspace = parsed.workspace || workspace;
    } else {
      if (typeof body.serverUrl === 'string' && body.serverUrl.trim()) serverUrl = body.serverUrl.trim();
      if (typeof body.token === 'string' && body.token.trim()) token = body.token.trim();
    }
    return { serverUrl, token, workspace, configText };
  }

  function selectionsFromBody(body = {}) {
    const entries = body.entries !== undefined ? systemEntriesOnly(normalizeEntries(body.entries)) : systemEntriesOnly(current.entries);
    const plugins = body.plugins !== undefined ? readPluginConfig(body.plugins) : current.plugins;
    const credentials = body.credentials !== undefined ? normalizeCredentials(body.credentials, current.credentials) : current.credentials;
    const folders = body.folders !== undefined ? normalizeFolders(body.folders, { strict: true }) : current.folders;
    const watch = typeof body.watch === 'boolean' ? body.watch : current.watch;
    const skills = body.skills !== undefined ? normalizeSkillsConfig(body.skills, current.skills) : current.skills;
    const mcp = body.mcp !== undefined ? normalizeMcpConfig(body.mcp, current.mcp) : current.mcp;
    return { entries, plugins, credentials, folders, watch, skills, mcp };
  }

  function hasSyncSelection(selections) {
    return effectiveEntriesFor(selections).length > 0 || selections.plugins.enabled
      || selections.credentials.enabled || selections.folders.length > 0
      || (selections.skills?.enabled === true && selections.skills.allow.length > 0)
      || (selections.mcp?.enabled === true && selections.mcp.allow.length > 0);
  }

  async function verifyFromPanel(body) {
    const candidate = await resolveCandidate(body);
    const verified = candidate.configText
      ? await verifyConnection({ configText: candidate.configText, timeoutMs: Math.min(timeoutMs, 8000) })
      : await verifyConnection({ serverUrl: candidate.serverUrl, token: candidate.token, timeoutMs: Math.min(timeoutMs, 8000) });
    if (!candidate.workspace) throw Object.assign(new Error('同步空间 workspace 不能为空'), { code: 'workspace_required' });
    const selections = selectionsFromBody(body);
    if (!hasSyncSelection(selections)) throw Object.assign(new Error('至少选择一项同步内容'), { code: 'sync_selection_required' });
    const saved = {
      serverUrl: verified.server, workspace: candidate.workspace,
      token: candidate.token || parsedToken(candidate.configText),
      ...selections,
    };
    return { verified, saved };
  }

  function parsedToken(configText) {
    return configText ? parseAuthorizationConfig(configText).token : '';
  }

  async function verifyHandler(body) {
    const { verified, saved } = await verifyFromPanel({ ...body, save: false });
    return {
      serverUrl: saved.serverUrl, workspace: saved.workspace,
      entries: saved.entries, plugins: saved.plugins, credentials: publicCredentials(saved.credentials), folders: saved.folders, watch: saved.watch,
      skills: saved.skills, mcp: saved.mcp,
      instance: verified.instance, device: verified.device, checksum: verified.checksum,
    };
  }

  async function saveHandler(body) {
    const { verified, saved } = await verifyFromPanel({ ...body, save: true });
    const next = {
      serverUrl: saved.serverUrl, workspace: saved.workspace, token: saved.token,
      entries: saved.entries, plugins: saved.plugins, credentials: saved.credentials, folders: saved.folders, watch: saved.watch,
      skills: saved.skills, mcp: saved.mcp,
    };
    applyRuntime(next, true);
    return {
      serverUrl: next.serverUrl, workspace: next.workspace, entries: next.entries,
      plugins: next.plugins, credentials: publicCredentials(next.credentials), folders: next.folders, watch: next.watch,
      skills: next.skills, mcp: next.mcp,
      instance: verified.instance, device: verified.device, connected: true,
    };
  }

  async function catalogHandler() {
    const configuration = typeof editor?.configuration === 'function' ? editor.configuration() : [];
    const owners = entryOwnerMap();
    const byId = new Map();
    for (const info of configuration) {
      const id = info?.entry?.options?.id;
      if (id) byId.set(id, info);
    }
    const systemMap = new Map();
    for (const id of SYSTEM_ENTRY_IDS) {
      systemMap.set(id, { id, label: ENTRY_LABELS[id] || id, selected: current.entries.includes(id) });
    }
    for (const info of configuration) {
      const id = info?.entry?.options?.id;
      const owner = owners[id];
      if (!id || id === selfEntryId || systemMap.has(id) || !isOfficialOwner(owner)) continue;
      let present = false;
      try { present = readLocalEntryState(info)?.present === true; } catch { /* ignore */ }
      if (!present && !current.entries.includes(id)) continue;
      systemMap.set(id, { id, label: ENTRY_LABELS[id] || id, selected: current.entries.includes(id) });
    }
    for (const id of current.entries) {
      if (!systemMap.has(id)) systemMap.set(id, { id, label: ENTRY_LABELS[id] || id, selected: true });
    }
    const entries = [...systemMap.values()].sort((a, b) =>
      Number(b.selected) - Number(a.selected)
      || (SYSTEM_ENTRY_IDS.indexOf(a.id) + 1 || 999) - (SYSTEM_ENTRY_IDS.indexOf(b.id) + 1 || 999)
      || a.label.localeCompare(b.label, 'zh-CN'));

    // Config overrides owned by third-party plugins are presented inside their
    // plugin row and included automatically whenever that plugin is selected.
    const pluginConfigs = new Map();
    for (const info of configuration) {
      const id = info?.entry?.options?.id;
      const owner = owners[id];
      if (!id || id === selfEntryId || !owner || isOfficialOwner(owner)) continue;
      let present = false;
      try { present = readLocalEntryState(info)?.present === true; } catch { /* ignore */ }
      if (!present) continue;
      if (!pluginConfigs.has(owner)) pluginConfigs.set(owner, []);
      pluginConfigs.get(owner).push({ id, label: ENTRY_LABELS[id] || id });
    }
    const autoInstall = current.plugins.autoInstall !== false;

    const plugins = [];
    const pluginManager = typeof ctx.get === 'function' ? ctx.get('pluginManager') : undefined;
    if (pluginManager && typeof pluginManager.listBundles === 'function') {
      try {
        const listed = await pluginManager.listBundles();
        for (const bundle of Array.isArray(listed) ? listed : []) {
          if (!bundle || bundle.installed !== true || bundle.availability !== 'profile') continue;
          if (!allowedBundleName(bundle.name) || !isPortableSource(bundle.source)) continue;
          plugins.push({
            name: bundle.name, version: bundle.version || '', description: bundle.description || '',
            selected: current.plugins.enabled === true && (autoInstall || current.plugins.allow.includes(bundle.name)),
            configs: pluginConfigs.get(bundle.name) || [],
          });
        }
      } catch (error) { logError(logger, `plugin catalog unavailable: ${error?.message ?? error}`); }
    }
    for (const name of current.plugins.allow) {
      if (!plugins.some(item => item.name === name)) {
        plugins.push({ name, version: '', description: '', selected: true, configs: pluginConfigs.get(name) || [] });
      }
    }
    plugins.sort((a, b) => Number(b.selected) - Number(a.selected) || a.name.localeCompare(b.name));

    const credentialsPath = current.credentials.path
      ? (path.isAbsolute(current.credentials.path) ? current.credentials.path : path.resolve(dshHome, current.credentials.path))
      : path.join(dshHome, '.credentials.yaml');
    const skillRoots = defaultSkillRoots({ dshHome, agentsHome: process.env.DSH_AGENTS_HOME || path.join(os.homedir(), '.agents') });
    const skillNames = new Set();
    for (const root of skillRoots) {
      let entries = [];
      try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { /* missing root */ }
      for (const entry of entries) {
        const name = entry.isDirectory() ? entry.name : entry.name.endsWith('.md') ? entry.name.slice(0, -3) : '';
        if (isValidSkillName(name) && findLocalSkill(name, skillRoots)) skillNames.add(name);
      }
    }
    let mcpAvailable = [];
    try { mcpAvailable = Object.keys(readMcpServers(editor)).filter(isValidMcpName); } catch { /* MCP manager unavailable */ }
    return {
      entries, plugins, autoInstall,
      credentials: { selected: current.credentials.enabled, ...publicCredentials(current.credentials), path: credentialsPath },
      folders: current.folders.map(folder => ({ ...folder })),
      watch: current.watch,
      skills: { selected: current.skills.enabled, allow: current.skills.allow, available: [...skillNames].sort(), roots: skillRoots },
      mcp: { selected: current.mcp.enabled, allow: current.mcp.allow, available: mcpAvailable.sort() },
    };
  }

  let control = null;
  const panelEnabled = config.panel?.enabled !== false;
  const panelPort = Number(config.panel?.port) || 17891;
  if (panelEnabled) {
    control = new ControlServer({
      getStatus: connectionStatus, verify: verifyHandler, save: saveHandler,
      getCatalog: catalogHandler,
      getLogs: body => syncLog.snapshot({ limit: body?.limit }),
      clearLogs: () => syncLog.clear(),
      port: panelPort, logger,
    });
    control.start().then(() => logInfo(logger, `settings panel control listening on 127.0.0.1:${panelPort}`))
      .catch(error => { control = null; logError(logger, `settings panel control failed to start on 127.0.0.1:${panelPort}: ${error.message}`); });
  }

  ctx.effect(() => () => {
    stopStack();
    control?.stop().catch(() => {});
  });
}

// Re-exported for tests and tooling; DSH only calls apply().
export { SyncEngine, StateStore, readLocalEntryState } from './sync.mjs';
export { SyncHubClient, SyncHubError } from './client.mjs';
export { decodeState, encodeState, hashText, mergeEntryStates } from './payload.mjs';
export { PluginSyncEngine, PLUGIN_SYNC_KEY, buildLocalManifest, parseRemoteManifest } from './plugins.mjs';
export { CredentialsSyncEngine, CREDENTIALS_SYNC_KEY, sealCredentials, openCredentials, snapshotHash } from './secrets.mjs';
export { FolderSyncEngine, folderKey, scanFolder, parseFolderSnapshot, applyFolderSnapshot } from './folders.mjs';
export { LocalWatcher } from './watch.mjs';
export {
  ConnectionError, verifyConnection, parseAuthorizationConfig, normalizeServerUrl,
  connectionChecksum, canonicalJson,
} from './connect.mjs';
export { ControlServer } from './control.mjs';
export { normalizeCredentials, publicCredentials, passphraseAvailability };
