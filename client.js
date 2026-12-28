/* DSH Client settings section for SyncHub. Plain browser module; React is
   provided by the DSH module loader (no bundled React). */
window.__ModuleLoader__.load({
  id: 'synchub-dsh',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useState } = React;
    const CONTROL_WS = 'ws://127.0.0.1:17891/ws';
    const CONTROL_UNAVAILABLE = '本地 WebSocket 控制接口不可用：请确认 SyncHub 插件已启用且面板端口 17891 未被占用';
    let controlRequestSeq = 0;
    let directoryPicker = null;

    const css = `
      .synchub-panel { display:flex; flex-direction:column; gap:16px; width:100%; max-width:760px; color:inherit; }
      .synchub-panel * { box-sizing:border-box; }
      .synchub-panel h2 { margin:0; font-size:19px; font-weight:650; }
      .synchub-panel p { margin:0; line-height:1.65; opacity:.72; font-size:12px; }
      .synchub-card { border:1px solid rgba(127,127,127,.22); border-radius:14px; padding:16px; background:rgba(127,127,127,.055); display:flex; flex-direction:column; gap:12px; }
      .synchub-status { display:flex; align-items:center; gap:9px; font-size:13px; font-weight:600; }
      .synchub-status-dot { width:9px; height:9px; border-radius:50%; background:#dd8a2a; box-shadow:0 0 0 4px rgba(221,138,42,.14); flex:0 0 auto; }
      .synchub-status.ok .synchub-status-dot { background:#2eaa72; box-shadow:0 0 0 4px rgba(46,170,114,.15); }
      .synchub-status.bad .synchub-status-dot { background:#d85959; box-shadow:0 0 0 4px rgba(216,89,89,.14); }
      .synchub-status-meta { font-size:11.5px; opacity:.68; font-weight:400; overflow-wrap:anywhere; }
      .synchub-row { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
      .synchub-field { display:flex; flex-direction:column; gap:5px; }
      .synchub-field.full { grid-column:1 / -1; }
      .synchub-field label { font-size:11.5px; font-weight:600; opacity:.82; }
      .synchub-field input, .synchub-field textarea { width:100%; padding:8px 10px; border:1px solid rgba(127,127,127,.28); border-radius:9px; background:rgba(127,127,127,.06); color:inherit; font:inherit; font-size:12.5px; outline:none; }
      .synchub-field input:focus, .synchub-field textarea:focus { border-color:#3b82f6; box-shadow:0 0 0 3px rgba(59,130,246,.12); }
      .synchub-field textarea { min-height:74px; resize:vertical; font-family:ui-monospace, SFMono-Regular, Consolas, monospace; font-size:11px; }
      .synchub-field small { font-size:10.5px; opacity:.62; line-height:1.55; }
      .synchub-check-grid { display:grid; grid-template-columns:1fr 1fr; gap:6px 8px; }
      .synchub-check { display:flex; align-items:center; gap:7px; min-width:0; padding:6px 8px; border:1px solid rgba(127,127,127,.2); border-radius:8px; background:rgba(127,127,127,.04); font-size:12px; cursor:pointer; }
      .synchub-check input { width:14px; height:14px; margin:0; flex:0 0 auto; accent-color:#3b82f6; }
      .synchub-check span { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .synchub-check code { margin-left:auto; font-family:ui-monospace, SFMono-Regular, Consolas, monospace; font-size:10px; opacity:.55; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .synchub-check-wide { width:100%; }
      .synchub-hint { font-size:10px; opacity:.62; font-weight:500; }
      .synchub-credential-passphrase { display:flex; align-items:center; gap:6px; margin-top:8px; }
      .synchub-credential-passphrase input { flex:1; min-width:0; }
      .synchub-plugin-grid { align-items:start; }
      .synchub-plugin-item { display:flex; flex-direction:column; gap:4px; min-width:0; }
      .synchub-plugin-configs { display:flex; align-items:center; gap:5px; flex-wrap:wrap; padding:0 6px; font-size:10px; opacity:.62; }
      .synchub-plugin-configs code { padding:1px 5px; border-radius:5px; background:rgba(127,127,127,.1); font-family:ui-monospace, SFMono-Regular, Consolas, monospace; font-size:9.5px; }
      .synchub-warn { color:#b87910 !important; opacity:.9 !important; }
      .synchub-folder-list { display:flex; flex-direction:column; gap:5px; }
      .synchub-folder-row { display:flex; align-items:center; gap:8px; padding:5px 8px; border:1px solid rgba(127,127,127,.18); border-radius:8px; background:rgba(127,127,127,.035); }
      .synchub-folder-row code { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-family:ui-monospace, SFMono-Regular, Consolas, monospace; font-size:10.5px; opacity:.8; }
      .synchub-folder-add { display:flex; align-items:center; gap:6px; }
      .synchub-folder-add input { flex:1; min-width:0; }
      .synchub-folder-add .synchub-btn { height:32px; }
      .synchub-actions { display:flex; align-items:center; flex-wrap:wrap; gap:9px; }
      .synchub-btn { display:inline-flex; align-items:center; justify-content:center; gap:6px; height:34px; padding:0 13px; border:1px solid rgba(127,127,127,.28); border-radius:9px; background:rgba(127,127,127,.08); color:inherit; font:inherit; font-size:12px; font-weight:600; cursor:pointer; }
      .synchub-btn.primary { border-color:transparent; background:#1c1c1e; color:#fff; }
      .synchub-btn:disabled { opacity:.5; cursor:default; }
      .synchub-notice { padding:9px 11px; border-radius:9px; font-size:12px; line-height:1.55; }
      .synchub-notice.ok { background:rgba(46,170,114,.12); color:#21865a; }
      .synchub-notice.err { background:rgba(216,89,89,.12); color:#b54545; }
      .synchub-muted { font-size:11px; opacity:.58; }
      .synchub-log-card { border:1px solid rgba(127,127,127,.22); border-radius:14px; padding:14px; background:rgba(127,127,127,.045); display:flex; flex-direction:column; gap:10px; }
      .synchub-log-head { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; }
      .synchub-log-title { display:flex; align-items:center; gap:8px; font-size:13px; font-weight:700; }
      .synchub-log-live { width:8px; height:8px; border-radius:50%; background:#dd8a2a; flex:0 0 auto; }
      .synchub-log-live.ok { background:#2eaa72; box-shadow:0 0 0 3px rgba(46,170,114,.14); }
      .synchub-log-sub { font-size:10.5px; opacity:.58; font-weight:400; }
      .synchub-log-actions { display:flex; align-items:center; gap:6px; }
      .synchub-log-actions select, .synchub-log-btn { height:28px; padding:0 8px; border:1px solid rgba(127,127,127,.26); border-radius:8px; background:rgba(127,127,127,.06); color:inherit; font:inherit; font-size:11px; cursor:pointer; }
      .synchub-log-list { display:flex; flex-direction:column; gap:7px; max-height:390px; overflow:auto; padding-right:2px; }
      .synchub-log-entry { border:1px solid rgba(127,127,127,.16); border-left:3px solid #d69a2d; border-radius:9px; padding:8px 10px; background:rgba(127,127,127,.035); display:flex; flex-direction:column; gap:4px; }
      .synchub-log-entry.receive { border-left-color:#2eaa72; }
      .synchub-log-entry.info { border-left-color:#4f8df7; }
      .synchub-log-entry.error { border-left-color:#dc5a5a; background:rgba(220,90,90,.055); }
      .synchub-log-row-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
      .synchub-log-action { display:flex; align-items:center; gap:6px; font-size:12px; font-weight:600; }
      .synchub-log-type { font-size:10px; font-weight:600; padding:1px 6px; border-radius:6px; background:rgba(214,154,45,.14); color:#b87910; }
      .synchub-log-type.receive { background:rgba(46,170,114,.13); color:#21865a; }
      .synchub-log-type.info { background:rgba(79,141,247,.12); color:#3f75d4; }
      .synchub-log-type.error { background:rgba(220,90,90,.13); color:#b54545; }
      .synchub-log-check { font-size:11px; color:#2eaa72; }
      .synchub-log-entry.error .synchub-log-check { color:#d85959; }
      .synchub-log-meta { display:flex; align-items:center; gap:8px; flex-wrap:wrap; font-size:10.5px; opacity:.66; }
      .synchub-log-meta code { font-family:ui-monospace, SFMono-Regular, Consolas, monospace; font-size:10px; }
      .synchub-log-meta time { margin-left:auto; opacity:.8; white-space:nowrap; }
      .synchub-log-summary { border:1px solid rgba(79,141,247,.28); border-left:4px solid #4f8df7; border-radius:10px; padding:10px 11px; background:rgba(79,141,247,.075); display:flex; flex-direction:column; gap:7px; }
      .synchub-log-summary-head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
      .synchub-log-summary-title { display:flex; align-items:center; gap:6px; font-size:12.5px; font-weight:700; }
      .synchub-log-summary-title .ok { color:#3f8fe0; }
      .synchub-log-summary-meta { margin-left:auto; display:flex; align-items:center; gap:8px; font-size:10px; opacity:.64; font-weight:400; }
      .synchub-log-tag { padding:1px 6px; border-radius:6px; background:rgba(79,141,247,.15); color:#3f75d4; font-size:9.5px; font-weight:600; }
      .synchub-log-nochange { font-size:10px; opacity:.55; font-weight:400; }
      .synchub-log-summary-badges { display:flex; gap:6px; flex-wrap:wrap; }
      .synchub-log-badge { display:inline-flex; align-items:center; gap:4px; padding:1px 7px; border-radius:6px; font-size:10px; font-weight:600; background:rgba(127,127,127,.1); }
      .synchub-log-badge.config { background:rgba(79,141,247,.13); color:#3f75d4; }
      .synchub-log-badge.plugins { background:rgba(46,170,114,.13); color:#21865a; }
      .synchub-log-badge.credentials { background:rgba(186,120,70,.14); color:#a4661d; }
      .synchub-log-badge.folders { background:rgba(126,100,220,.13); color:#6a55c4; }
      .synchub-log-empty { padding:18px 10px; text-align:center; font-size:11px; opacity:.55; }
      .synchub-log-error { color:#b54545; font-size:11px; }
      @media (prefers-color-scheme: dark) {
        .synchub-log-type { color:#f0b657; } .synchub-log-type.receive, .synchub-log-badge.plugins { color:#6fd6a4; }
        .synchub-log-type.info, .synchub-log-badge.config { color:#8bb3ff; } .synchub-log-type.error { color:#ff8d8d; }
        .synchub-log-tag { color:#8bb3ff; } .synchub-log-badge.credentials { color:#e6ab7d; } .synchub-log-badge.folders { color:#b8a7ff; }
      }
      .synchub-toast-layer { position:fixed; top:48px; right:18px; z-index:9999; display:flex; flex-direction:column; align-items:flex-end; gap:8px; pointer-events:none; }
      .synchub-log-page { height:100%; min-height:100%; overflow:auto; padding:26px 30px 48px; display:flex; flex-direction:column; gap:14px; color:inherit; background:transparent; box-sizing:border-box; }
      .synchub-log-page * { box-sizing:border-box; }
      .synchub-log-page-head { display:flex; align-items:flex-start; justify-content:space-between; gap:14px; flex-wrap:wrap; }
      .synchub-log-page-head h1 { margin:0; font-size:21px; font-weight:680; letter-spacing:-.01em; }
      .synchub-log-page-sub { display:flex; align-items:center; gap:7px; margin-top:5px; font-size:11px; opacity:.58; }
      .synchub-log-page-stats { display:flex; align-items:center; gap:7px; flex-wrap:wrap; }
      .synchub-log-stat { padding:4px 9px; border:1px solid rgba(127,127,127,.2); border-radius:8px; background:rgba(127,127,127,.05); font-size:11px; opacity:.82; }
      .synchub-log-stat.err { color:#c04d4d; border-color:rgba(220,90,90,.25); background:rgba(220,90,90,.06); }
      .synchub-log-page .synchub-log-list { max-height:none; overflow:visible; padding-right:0; }
      .synchub-log-page .synchub-log-entry { padding:10px 12px; }
      .synchub-log-page .synchub-log-action { font-size:13px; }
      .synchub-log-page .synchub-log-meta { font-size:11px; }
      .synchub-log-load-more { align-self:center; height:30px; padding:0 14px; border:1px solid rgba(127,127,127,.24); border-radius:8px; background:rgba(127,127,127,.06); color:inherit; font:inherit; font-size:11px; cursor:pointer; }
      .synchub-sync-toast { display:flex; align-items:center; gap:8px; min-width:118px; max-width:360px; padding:10px 14px; border-radius:10px; background:#1c1c1e; color:#fff; font:500 13px/1.35 -apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif; box-shadow:0 8px 26px rgba(0,0,0,.28); animation:synchub-toast-in .18s ease-out; }
      .synchub-sync-toast-mark { display:inline-flex; align-items:center; justify-content:center; width:18px; height:18px; border-radius:50%; background:rgba(255,255,255,.14); font-size:11px; flex:0 0 auto; }
      .synchub-sync-toast.complete .synchub-sync-toast-mark { background:#2eaa72; color:#fff; }
      .synchub-sync-toast.start .synchub-sync-toast-mark { color:#f0c36b; }
      @keyframes synchub-toast-in { from { opacity:0; transform:translateY(-4px); } to { opacity:1; transform:translateY(0); } }
      @media (prefers-color-scheme: dark) { .synchub-btn.primary { background:#f2f2f2; color:#161616; } .synchub-notice.ok { color:#6fd6a4; } .synchub-notice.err { color:#ff8d8d; } }
      @media (max-width:640px) { .synchub-row { grid-template-columns:1fr; } }
    `;

    async function control(path, options = {}) {
      const action = String(path).replace(/^\//, '');
      return await new Promise((resolve, reject) => {
        let socket;
        let settled = false;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { socket?.close(); } catch { /* ignore */ }
          fn(value);
        };
        const timer = setTimeout(() => finish(reject, new Error(CONTROL_UNAVAILABLE)), 15_000);
        try {
          socket = new WebSocket(CONTROL_WS);
        } catch {
          finish(reject, new Error(CONTROL_UNAVAILABLE));
          return;
        }
        socket.addEventListener('open', () => {
          socket.send(JSON.stringify({
            type: 'req', id: `ui-${Date.now()}-${++controlRequestSeq}`,
            action, body: options.body ?? undefined,
          }));
        });
        socket.addEventListener('message', event => {
          let data = null;
          try { data = JSON.parse(event.data); } catch { /* ignore malformed frame */ }
          if (!data || data.type !== 'res') return;
          if (data.ok === true) finish(resolve, data.result);
          else finish(reject, new Error(data?.error?.message || '本地控制请求失败'));
        });
        socket.addEventListener('error', () => finish(reject, new Error(CONTROL_UNAVAILABLE)));
        socket.addEventListener('close', () => { if (!settled) finish(reject, new Error(CONTROL_UNAVAILABLE)); });
      });
    }

    const logClock = ts => {
      try { return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
      catch { return ''; }
    };

    function filterLogEntries(logs, filter) {
      return logs.filter(entry =>
        filter === 'all' ? true : filter === 'failed' ? entry.status === 'error' : entry.category === filter);
    }

    function renderLogEntries(entries) {
      return entries.map(entry => {
        if (entry.category === 'summary') {
          const stats = entry.stats || {};
          const changed = [['config', '配置'], ['plugins', '插件'], ['credentials', '凭据'], ['folders', '文件夹'], ['skills', '技能'], ['mcp', 'MCP']].filter(([key]) => Number(stats[key]) > 0);
          return h('div', { className: 'synchub-log-summary', key: `log-${entry.id}` },
            h('div', { className: 'synchub-log-summary-head' },
              h('div', { className: 'synchub-log-summary-title' },
                h('span', { className: 'ok' }, '✓'), entry.action,
                changed.length === 0 ? h('span', { className: 'synchub-log-nochange' }, '无内容变更') : null),
              h('div', { className: 'synchub-log-summary-meta' },
                h('span', { className: 'synchub-log-tag' }, '信息'), h('span', null, logClock(entry.timestamp)))),
            changed.length ? h('div', { className: 'synchub-log-summary-badges' },
              changed.map(([key, label]) => h('span', { key, className: `synchub-log-badge ${key}` }, `${label} ${stats[key]}`))) : null,
            Number(entry.failures) > 0 ? h('div', { className: 'synchub-log-error' }, `失败 ${entry.failures} 项`) : null);
        }
        const type = entry.status === 'error' ? 'error' : entry.type === 'receive' ? 'receive' : entry.type === 'send' ? 'send' : 'info';
        const label = entry.status === 'error' ? '错误' : entry.type === 'receive' ? '接收' : entry.type === 'send' ? '发送' : '信息';
        return h('div', { className: `synchub-log-entry ${type}`, key: `log-${entry.id}` },
          h('div', { className: 'synchub-log-row-head' },
            h('div', { className: 'synchub-log-action' },
              h('span', { className: `synchub-log-type ${type}` }, `${entry.type === 'receive' ? '↓ ' : entry.type === 'send' ? '↑ ' : ''}${label}`),
              h('span', null, entry.action)),
            h('span', { className: 'synchub-log-check' }, entry.status === 'error' ? '✕' : '✓')),
          h('div', { className: 'synchub-log-meta' },
            entry.key ? h('code', null, entry.key) : null,
            entry.message ? h('span', null, entry.message) : null,
            h('time', null, logClock(entry.timestamp))));
      });
    }

    function SyncHubSettings() {
      const [status, setStatus] = useState(null);
      const [loading, setLoading] = useState(true);
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState(null);
      const [pasteText, setPasteText] = useState('');
      const [form, setForm] = useState({
        serverUrl: '', workspace: '', token: '', entries: [], plugins: [], pluginsAutoInstall: true, credentials: false, credentialsPassphrase: '', clearPassphrase: false, folders: [], watch: true, skills: false, skillsAllow: '', mcp: false, mcpAllow: '',
      });
      const [catalog, setCatalog] = useState({ entries: [], plugins: [], credentials: {}, folders: [], watch: true, skills: { available: [] }, mcp: { available: [] } });
      const [folderInput, setFolderInput] = useState('');

      async function loadStatus() {
        setLoading(true);
        setError('');
        try {
          const result = await control('/status');
          setStatus(result);
          setForm(current => ({
            ...current,
            serverUrl: result.serverUrl || current.serverUrl,
            workspace: result.workspace || current.workspace,
            entries: Array.isArray(result.entries) ? result.entries : current.entries,
            plugins: Array.isArray(result.plugins?.allow) ? result.plugins.allow : current.plugins,
            pluginsAutoInstall: result.plugins?.autoInstall !== false,
            credentials: result.credentials?.enabled === true,
            credentialsPassphrase: '', clearPassphrase: false,
            folders: Array.isArray(result.folders) ? result.folders : current.folders,
            watch: result.watch !== false,
            skills: result.skills?.enabled === true,
            skillsAllow: Array.isArray(result.skills?.allow) ? result.skills.allow.join(', ') : current.skillsAllow,
            mcp: result.mcp?.enabled === true,
            mcpAllow: Array.isArray(result.mcp?.allow) ? result.mcp.allow.join(', ') : current.mcpAllow,
            token: '',
          }));
        } catch (caught) {
          setError(caught.message);
        } finally { setLoading(false); }
      }

      async function loadCatalog() {
        try {
          const result = await control('/catalog');
          if (result && typeof result === 'object') setCatalog(result);
        } catch { /* catalog unavailable; form stays usable */ }
      }

      useEffect(() => { loadStatus(); loadCatalog(); }, []);

      function update(key, value) { setForm(current => ({ ...current, [key]: value })); }
      function toggleSelection(key, value, checked) {
        setForm(current => {
          const list = Array.isArray(current[key]) ? current[key] : [];
          return { ...current, [key]: checked ? [...new Set([...list, value])] : list.filter(item => item !== value) };
        });
      }
      function addFolderPath(raw) {
        const target = String(raw || '').trim();
        if (!target) return;
        setForm(current => current.folders.some(folder => String(folder.path).toLowerCase() === target.toLowerCase())
          ? current
          : { ...current, folders: [...current.folders, { path: target }] });
        setFolderInput('');
      }
      async function pickFolder() {
        try {
          const selected = await directoryPicker?.pickDirectory?.();
          if (typeof selected === 'string' && selected.trim()) addFolderPath(selected.trim());
        } catch (caught) { setNotice({ type: 'err', text: `选择文件夹失败：${caught.message}` }); }
      }
      function selectionPayload() {
        const catalogPluginNames = (Array.isArray(catalog.plugins) ? catalog.plugins : [])
          .map(plugin => plugin?.name).filter(name => typeof name === 'string' && name);
        return {
          entries: form.entries,
          plugins: {
            enabled: form.pluginsAutoInstall || form.plugins.length > 0,
            allow: form.pluginsAutoInstall ? [...new Set([...form.plugins, ...catalogPluginNames])] : form.plugins,
            autoInstall: form.pluginsAutoInstall,
          },
          credentials: {
            enabled: form.credentials,
            ...(form.credentials && form.credentialsPassphrase.length > 0 ? { passphrase: form.credentialsPassphrase } : {}),
            ...(form.clearPassphrase ? { clearPassphrase: true } : {}),
          },
          folders: form.folders.map(folder => ({ name: folder.name, path: folder.path })),
          watch: form.watch,
          skills: {
            enabled: form.skills,
            allow: form.skillsAllow.split(/[,\n]/).map(name => name.trim()).filter(Boolean),
          },
          mcp: {
            enabled: form.mcp,
            allow: form.mcpAllow.split(/[,\n]/).map(name => name.trim()).filter(Boolean),
          },
        };
      }
      function payload() {
        if (pasteText.trim()) {
          return { configText: pasteText.trim(), workspace: form.workspace.trim(), ...selectionPayload() };
        }
        return {
          serverUrl: form.serverUrl.trim(), workspace: form.workspace.trim(),
          token: form.token.trim() || undefined, ...selectionPayload(),
        };
      }

      async function verify() {
        setBusy('verify'); setNotice(null);
        try {
          const result = await control('/verify', { method: 'POST', body: payload() });
          setStatus(current => ({ ...current, ...result, connected: true, hasToken: true }));
          setForm(current => ({
            ...current, serverUrl: result.serverUrl || current.serverUrl,
            workspace: result.workspace || current.workspace,
          }));
          setNotice({ type: 'ok', text: `连接校验通过 · ${result.instance?.name || 'SyncHub'} / ${result.device?.name || result.device?.id || ''}` });
        } catch (caught) { setNotice({ type: 'err', text: `连接校验失败：${caught.message}` }); }
        finally { setBusy(''); }
      }

      async function save() {
        setBusy('save'); setNotice(null);
        try {
          await control('/save', { method: 'POST', body: payload() });
          setPasteText('');
          setNotice({ type: 'ok', text: '已保存并连接，SyncHub 适配器正在使用新的配置。' });
          await loadStatus();
          await loadCatalog();
        } catch (caught) { setNotice({ type: 'err', text: `保存失败：${caught.message}` }); }
        finally { setBusy(''); }
      }

      const entryOptions = Array.isArray(catalog.entries) && catalog.entries.length
        ? catalog.entries : form.entries.map(id => ({ id, label: id }));
      const pluginOptions = Array.isArray(catalog.plugins) && catalog.plugins.length
        ? catalog.plugins : form.plugins.map(name => ({ name, version: '', description: '' }));
      const passphraseSet = Boolean(form.credentialsPassphrase.length > 0 || catalog.credentials?.passphraseSet);
      const passphraseSource = form.credentialsPassphrase.length > 0 ? 'new' : (catalog.credentials?.passphraseSource || 'none');

      return h('div', { className: 'synchub-panel' },
        h('style', null, css),
        h('div', null,
          h('h2', null, 'SyncHub 同步连接'),
        ),
        error
          ? h('div', { className: 'synchub-notice err' }, error)
          : h('div', { className: `synchub-card` },
              h('div', { className: `synchub-status ${status?.connected ? 'ok' : status ? 'bad' : ''}` },
                h('span', { className: 'synchub-status-dot' }),
                status?.connected ? '服务已连接' : loading ? '正在读取连接状态…' : '尚未连接',
              ),
              status?.connected ? h('div', { className: 'synchub-status-meta' },
                `${status.instance?.name || 'SyncHub'} · ${status.device?.name || ''} (${status.device?.id || ''})`,
                status.serverUrl ? ` · ${status.serverUrl}` : '', status.workspace ? ` · 空间 ${status.workspace}` : '')
                : status?.error ? h('div', { className: 'synchub-status-meta' }, status.error) : null,
            ),
        notice ? h('div', { className: `synchub-notice ${notice.type}` }, notice.text) : null,
        !error ? h('div', { className: 'synchub-card' },
          h('div', { className: 'synchub-row' },
            h('div', { className: 'synchub-field' },
              h('label', { htmlFor: 'synchub-server' }, '服务器域名'),
              h('input', { id: 'synchub-server', value: form.serverUrl, placeholder: 'https://sync.example.com', spellCheck: false, autoComplete: 'off', onChange: event => update('serverUrl', event.target.value), disabled: Boolean(busy) })),
            h('div', { className: 'synchub-field' },
              h('label', { htmlFor: 'synchub-workspace' }, '同步空间'),
              h('input', { id: 'synchub-workspace', value: form.workspace, placeholder: 'DSH', spellCheck: false, autoComplete: 'off', onChange: event => update('workspace', event.target.value), disabled: Boolean(busy) })),
          ),
          h('div', { className: 'synchub-field' },
            h('label', null, '系统配置'),
            h('div', { className: 'synchub-check-grid' },
              entryOptions.map(option => h('label', { key: option.id, className: 'synchub-check', title: option.id },
                h('input', { type: 'checkbox', checked: form.entries.includes(option.id), onChange: event => toggleSelection('entries', option.id, event.target.checked), disabled: Boolean(busy) }),
                h('span', null, option.label || option.id),
                option.label && option.label !== option.id ? h('code', null, option.id) : null)))),
          h('div', { className: 'synchub-field' },
            h('label', null, '插件'),
            h('label', {
              className: 'synchub-check synchub-check-wide',
              title: '打开后，新设备缺少的第三方可移植插件会根据远端 synchub/plugins 清单自动安装',
            },
              h('input', {
                type: 'checkbox', checked: form.pluginsAutoInstall,
                onChange: event => {
                  const enabled = event.target.checked;
                  setForm(current => ({
                    ...current,
                    pluginsAutoInstall: enabled,
                    plugins: enabled || current.plugins.length > 0
                      ? current.plugins
                      : (Array.isArray(catalog.plugins) ? catalog.plugins.map(plugin => plugin.name) : []),
                  }));
                },
                disabled: Boolean(busy),
              }),
              h('span', null, '允许自动安装远端插件')),
            pluginOptions.length > 0
              ? h('div', { className: 'synchub-check-grid synchub-plugin-grid' },
                  pluginOptions.map(option => h('div', { key: option.name, className: 'synchub-plugin-item' },
                    h('label', { className: 'synchub-check', title: option.description || option.name },
                      h('input', {
                        type: 'checkbox',
                        checked: form.pluginsAutoInstall ? true : form.plugins.includes(option.name),
                        onChange: event => toggleSelection('plugins', option.name, event.target.checked),
                        disabled: Boolean(busy) || form.pluginsAutoInstall,
                      }),
                      h('span', null, option.name),
                      option.version ? h('code', null, option.version) : null),
                    option.configs?.length ? h('div', { className: 'synchub-plugin-configs' },
                      '包含配置：', option.configs.map(config => h('code', { key: config.id }, config.label || config.id))) : null)))
              : h('div', { className: 'synchub-log-empty' }, '没有可同步的第三方插件')),
          h('div', { className: 'synchub-field' },
            h('label', { htmlFor: 'synchub-credentials' }, '凭据'),
            h('label', { className: 'synchub-check synchub-check-wide' },
              h('input', { id: 'synchub-credentials', type: 'checkbox', checked: form.credentials, onChange: event => update('credentials', event.target.checked), disabled: Boolean(busy) }),
              h('span', null, '.credentials.yaml（端到端加密）'),
              !passphraseSet ? h('code', { className: 'synchub-warn' }, '未设置加密口令')
                : passphraseSource === 'env' ? h('code', { className: 'synchub-hint' }, '口令来自环境变量') : null),
            form.credentials ? h('div', { className: 'synchub-credential-passphrase' },
              h('input', {
                id: 'synchub-credentials-passphrase', type: 'password', value: form.credentialsPassphrase,
                placeholder: passphraseSource === 'env' ? '已由环境变量提供；这里留空即可'
                  : passphraseSource === 'panel' ? '已保存在本机；留空保持不变'
                    : '输入加密口令（仅保存在本机，不上传）',
                autoComplete: 'new-password', spellCheck: false,
                onChange: event => setForm(current => ({ ...current, credentialsPassphrase: event.target.value, clearPassphrase: false })),
                disabled: Boolean(busy),
              }),
              catalog.credentials?.passphraseSource === 'panel' && form.credentialsPassphrase.length === 0
                ? h('button', {
                    type: 'button', className: 'synchub-log-btn', disabled: Boolean(busy),
                    onClick: () => setForm(current => ({ ...current, credentialsPassphrase: '', clearPassphrase: true })),
                  }, form.clearPassphrase ? '保存后清除' : '清除')
                : null) : null),
          h('div', { className: 'synchub-field' },
            h('label', null, '同步文件夹'),
            form.folders.length > 0 ? h('div', { className: 'synchub-folder-list' },
              form.folders.map(folder => h('div', { key: folder.path, className: 'synchub-folder-row' },
                h('code', { title: folder.path }, folder.path),
                h('button', {
                  type: 'button', className: 'synchub-log-btn', disabled: Boolean(busy),
                  onClick: () => setForm(current => ({ ...current, folders: current.folders.filter(item => item.path !== folder.path) })),
                  'aria-label': `移除文件夹 ${folder.path}`,
                }, '移除')))) : null,
            h('div', { className: 'synchub-folder-add' },
              h('input', {
                value: folderInput, onChange: event => setFolderInput(event.target.value),
                placeholder: '文件夹绝对路径', spellCheck: false, disabled: Boolean(busy),
                onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); addFolderPath(folderInput); } },
              }),
              h('button', { type: 'button', className: 'synchub-btn', onClick: () => addFolderPath(folderInput), disabled: Boolean(busy) || !folderInput.trim() }, '添加'),
              directoryPicker ? h('button', { type: 'button', className: 'synchub-btn', onClick: pickFolder, disabled: Boolean(busy) }, '选择…') : null)),
          h('div', { className: 'synchub-field' },
            h('label', { className: 'synchub-check synchub-check-wide' },
              h('input', { id: 'synchub-skills', type: 'checkbox', checked: form.skills, onChange: event => update('skills', event.target.checked), disabled: Boolean(busy) }),
              h('span', null, '自定义 Skills（按白名单）')),
            form.skills ? h('div', { className: 'synchub-folder-add' },
              h('input', {
                id: 'synchub-skills-allow', value: form.skillsAllow,
                placeholder: '技能名，用逗号分隔，例如 my-skill, another-skill',
                spellCheck: false, disabled: Boolean(busy),
                onChange: event => update('skillsAllow', event.target.value),
              })) : null,
            form.skills && Array.isArray(catalog.skills?.available) && catalog.skills.available.length
              ? h('small', { className: 'synchub-hint' }, '本机用户技能：' + catalog.skills.available.join(', ')) : null,
            h('small', { className: 'synchub-hint' }, '仅同步白名单中的用户技能（~/.dsh/skills、~/.agents/skills）；内置/插件自带技能不参与。单技能最多 200 个文件、单文件 512 KiB、总内容 2 MiB，符号链接与隐藏文件跳过。')),
          h('div', { className: 'synchub-field' },
            h('label', { className: 'synchub-check synchub-check-wide' },
              h('input', { id: 'synchub-mcp', type: 'checkbox', checked: form.mcp, onChange: event => update('mcp', event.target.checked), disabled: Boolean(busy) }),
              h('span', null, 'MCP 服务器定义（按白名单，仅非敏感字段）')),
            form.mcp ? h('div', { className: 'synchub-folder-add' },
              h('input', {
                id: 'synchub-mcp-allow', value: form.mcpAllow,
                placeholder: 'MCP 名称（字母/数字/_/-），用逗号分隔',
                spellCheck: false, disabled: Boolean(busy),
                onChange: event => update('mcpAllow', event.target.value),
              })) : null,
            form.mcp && Array.isArray(catalog.mcp?.available) && catalog.mcp.available.length
              ? h('small', { className: 'synchub-hint' }, '本机 MCP：' + catalog.mcp.available.join(', ')) : null,
            h('small', { className: 'synchub-hint' }, '只同步可移植的非敏感定义；env/headers 只能含 ${credential:REF} 模板，含明文密钥、cwd、OAuth、绝对命令路径或未知字段的服务器会跳过。新设备的远端 MCP 默认保持禁用，启用开关不在设备间覆盖。')),
          h('div', { className: 'synchub-field' },
            h('label', { className: 'synchub-check synchub-check-wide' },
              h('input', { type: 'checkbox', checked: form.watch, onChange: event => update('watch', event.target.checked), disabled: Boolean(busy) }),
              h('span', null, '本地变化监测'))),
          h('div', { className: 'synchub-field' },
            h('label', { htmlFor: 'synchub-token' }, '设备令牌'),
            h('input', { id: 'synchub-token', type: 'password', value: form.token, placeholder: status?.hasToken ? `已保存（${status.tokenSource === 'env' ? '环境变量' : '本地面板'}），留空保持不变` : '粘贴设备令牌', autoComplete: 'new-password', spellCheck: false, onChange: event => update('token', event.target.value), disabled: Boolean(busy) })),
          h('div', { className: 'synchub-actions' },
            h('button', { type: 'button', className: 'synchub-btn', onClick: verify, disabled: Boolean(busy) }, busy === 'verify' ? '正在校验…' : '验证连接'),
            h('button', { type: 'button', className: 'synchub-btn primary', onClick: save, disabled: Boolean(busy) }, busy === 'save' ? '正在保存…' : '保存并连接'),
          ),
        ) : null,
        !error ? h('div', { className: 'synchub-card' },
          h('div', { className: 'synchub-field' },
            h('label', { htmlFor: 'synchub-paste' }, '粘贴授权配置'),
            h('textarea', { id: 'synchub-paste', value: pasteText, placeholder: '粘贴 SyncHub 授权配置', spellCheck: false, onChange: event => setPasteText(event.target.value), disabled: Boolean(busy) }),
          ),
        ) : null,
      );
    }

    function SyncLogNavIcon({ size = 18 } = {}) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
      h('path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }),
      h('path', { d: 'M3 3v5h5' }),
      h('path', { d: 'M12 8v5l3 2' }));
    }

    function SyncLogPage() {
      const [logData, setLogData] = useState(null);
      const [logError, setLogError] = useState('');
      const [logFilter, setLogFilter] = useState('all');
      const [refreshKey, setRefreshKey] = useState(0);
      const [limit, setLimit] = useState(300);

      useEffect(() => {
        let cancelled = false;
        const load = async () => {
          try {
            const result = await control('/logs', { body: { limit } });
            if (!cancelled) { setLogData(result); setLogError(''); }
          } catch (caught) {
            if (!cancelled) setLogError(caught.message);
          }
        };
        load();
        const timer = setInterval(load, 1000);
        return () => { cancelled = true; clearInterval(timer); };
      }, [refreshKey, limit]);

      async function clearLogs() {
        try {
          await control('/clear_logs', { body: {} });
          setLogData(current => current ? { ...current, logs: [], notices: [], total: 0, errorCount: 0 } : current);
        } catch (caught) { setLogError(caught.message); }
      }

      const allLogs = Array.isArray(logData?.logs) ? logData.logs : [];
      const visibleLogs = filterLogEntries(allLogs, logFilter);
      const rows = renderLogEntries(visibleLogs);
      const total = Number(logData?.total ?? allLogs.length);
      const canLoadMore = allLogs.length >= limit && total > allLogs.length;

      return h('div', { className: 'synchub-log-page' },
        h('style', null, css),
        h('div', { className: 'synchub-log-page-head' },
          h('div', null,
            h('h1', null, '同步记录'),
            h('div', { className: 'synchub-log-page-sub' },
              h('span', { className: 'synchub-log-live ok' }), 'SyncHub · WebSocket · 本机落盘')),
          h('div', { className: 'synchub-log-actions' },
            h('select', { value: logFilter, onChange: event => setLogFilter(event.target.value), 'aria-label': '筛选同步记录' },
              h('option', { value: 'all' }, '全部'),
              h('option', { value: 'config' }, '配置'),
              h('option', { value: 'plugins' }, '插件'),
              h('option', { value: 'credentials' }, '凭据'),
              h('option', { value: 'folders' }, '文件夹'),
              h('option', { value: 'skills' }, '技能'),
              h('option', { value: 'mcp' }, 'MCP'),
              h('option', { value: 'failed' }, '仅失败')),
            h('button', { type: 'button', className: 'synchub-log-btn', onClick: () => setRefreshKey(value => value + 1) }, '刷新'),
            h('button', { type: 'button', className: 'synchub-log-btn', onClick: clearLogs }, '清空'))),
        h('div', { className: 'synchub-log-page-stats' },
          h('span', { className: 'synchub-log-stat' }, `全部 ${total}`),
          h('span', { className: 'synchub-log-stat' }, `显示 ${visibleLogs.length}`),
          h('span', { className: `synchub-log-stat ${Number(logData?.errorCount) > 0 ? 'err' : ''}` }, `错误 ${Number(logData?.errorCount ?? 0)}`)),
        logError ? h('div', { className: 'synchub-log-error' }, logError) : null,
        rows.length ? h('div', { className: 'synchub-log-list' }, rows) : h('div', { className: 'synchub-log-empty' }, '暂无同步记录'),
        canLoadMore ? h('button', {
          type: 'button', className: 'synchub-log-load-more',
          onClick: () => setLimit(current => Math.min(5000, current * 2)),
        }, `加载更多（${allLogs.length}/${total}）`) : null);
    }

    function SyncToastOverlay() {
      const [toast, setToast] = useState(null);
      useEffect(() => {
        let cancelled = false;
        let queue = [];
        let showing = false;
        let lastSeenNoticeId = 0;
        let showTimer = null;
        let gapTimer = null;
        const showNext = () => {
          if (cancelled || showing || queue.length === 0) return;
          showing = true;
          const next = queue.shift();
          setToast(next);
          showTimer = setTimeout(() => {
            if (cancelled) return;
            setToast(null);
            gapTimer = setTimeout(() => {
              gapTimer = null;
              showing = false;
              showNext();
            }, 220);
          }, 2300);
        };
        const poll = async () => {
          if (cancelled) return;
          try {
            const result = await control('/logs', { body: { limit: 1 } });
            const notices = Array.isArray(result?.notices) ? result.notices : [];
            for (const notice of notices) {
              if (!notice || typeof notice.id !== 'number' || notice.id <= lastSeenNoticeId) continue;
              lastSeenNoticeId = Math.max(lastSeenNoticeId, notice.id);
              if (Date.now() - Number(notice.timestamp || 0) > 30_000) continue;
              queue.push(notice);
            }
            showNext();
          } catch { /* local control may still be starting */ }
        };
        poll();
        const interval = setInterval(poll, 600);
        return () => {
          cancelled = true;
          clearInterval(interval);
          clearTimeout(showTimer);
          clearTimeout(gapTimer);
        };
      }, []);
      if (!toast) return null;
      return h('div', { className: 'synchub-toast-layer', 'aria-live': 'polite' },
        h('style', null, css),
        h('div', { className: `synchub-sync-toast ${toast.kind || ''}`, role: 'status' },
          h('span', { className: 'synchub-sync-toast-mark' }, toast.kind === 'start' ? '↻' : '✓'),
          h('span', null, toast.text)));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        try { directoryPicker = ctx.get?.('uiWorkspace') ?? directoryPicker; } catch { /* optional service */ }
        if (!directoryPicker && typeof ctx.inject === 'function') {
          try {
            ctx.inject(['uiWorkspace'], scoped => { directoryPicker = scoped.uiWorkspace; });
          } catch { /* optional service */ }
        }
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'synchub-connection', order: 80,
          label: 'SyncHub',
        }, SyncHubSettings));
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'synchub-sync-toast', order: 100,
          label: 'SyncHub 同步状态',
        }, SyncToastOverlay));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'synchub-logs', order: 20,
          label: '同步记录',
        }, SyncLogNavIcon));
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'synchub-logs',
        }, SyncLogPage));
      },
    };
  },
});
