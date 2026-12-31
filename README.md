# SyncHub DSH adapter

DeepSeek Harness (DSH) Host bundle that keeps chosen profile settings in sync with a SyncHub server over a WebSocket-first connection.

It can sync:

- selected DSH config entry overrides (`cordis.patch.yml` overrides, applied through `configEditor`)
- selected third-party plugin install/enable state (via the official `pluginManager`)
- optionally `.credentials.yaml` as end-to-end encrypted opaque data
- optionally allowlisted user-authored skills (file snapshots under `~/.dsh/skills` / `~/.agents/skills`)
- optionally allowlisted non-secret MCP server definitions (`mcp-manager.config.servers`)
- optionally selected local folders as opaque snapshots over TLS
- local changes are detected by a filesystem monitor and trigger an immediate sync

The SyncHub server itself is a separate private project and is **not** included in this repository.

## Requirements

- DSH `>=0.3.0-rc.4 <0.4.0` 或 `>=0.4.0-rc.1 <0.5.0`（0.8.2/0.8.3 已在 `0.3.0-rc.5` 验证；0.9.1 适配 `0.4.0-rc.1` 的 ConfigEditor/MCP manager/技能根约定。范围必须显式包含 0.4 预发布：SemVer 对 `>=0.3.0-rc.4 <0.5.0` 会排除 `0.4.0-rc.1`）
- A SyncHub server and a device token bound to a workspace

## Install

The bundle is a normal DSH profile bundle and has no runtime dependencies.

### From npm

Published as `synchub-dsh@0.9.2` (latest):

```text
plugin_manager install_bundle target="synchub-dsh"
```

or use DSH's Plugins → Add plugin / install entry with the package name.

### From GitHub

```text
plugin_manager install_bundle target="github:GTX300011/synchub-dsh"
```

A tarball (`npm pack`), extracted local directory, or a local path can also be installed through the DSH plugin manager.

Restart or reload DSH if the plugin manager asks for it. After installation open **Settings → SyncHub**.

## Configure

1. In the SyncHub admin console, create a device bound to the target workspace.
2. Open **DSH → Settings → SyncHub**.
3. Enter the server URL, workspace, and device token (or paste the connection config copied from the admin console).
4. Check the items to sync:
   - **System config** — DSH official `@deepseek-ai/*` settings (default model, chat UI, settings, account/onboarding, agent presets, custom providers, computer use); always available even with no third-party plugins configured
   - **Plugins** — installed portable third-party plugins. Each plugin also carries its own config override (for example `opencode-go` belongs to `dsh-opencode-go`, not to system config); checking a plugin syncs install/version/enabled state plus its config. `@deepseek-ai/*`, `synchub-dsh`, and `file:`/`link:` packages are excluded.
   - **允许自动安装远端插件** (`plugins.autoInstall`, default on) — while on, all installed portable third-party plugins are treated as selected and missing portable third-party plugins named by the remote `synchub/plugins` manifest are installed automatically. Turn it off to pick individual plugins; automatic installation still refuses official, self, and local-source packages.
   - **Credentials** — `.credentials.yaml` end-to-end encrypted. Enter the shared passphrase in the password field shown after checking it; it is stored only in the local panel file (0600), never returned by status/catalog, never logged and never synced. The `SYNCHUB_CREDENTIALS_PASSPHRASE` environment variable also works and takes precedence. Every device must use the same passphrase.
   - **Folders** — add an absolute folder path or use the directory picker
   - **自定义 Skills** — enable and enter a comma-separated allowlist of skill names (kebab-case). Only user roots `~/.dsh/skills` and `~/.agents/skills` are scanned; project skills, built-in skills and plugin-bundled skills are never uploaded. Hidden files, symlinks and oversized bundles are skipped/rejected; each skill allows up to 200 files, 512 KiB per file and 2 MiB raw total.
   - **MCP 服务器定义** — enable and enter a comma-separated allowlist of MCP server names. Only portable non-secret definitions are synced; literal env/header values, `cwd`, `oauth`, absolute command paths, unknown fields and secret-looking URL query parameters make a server local-only and skip it with a warning. `env`/`headers` values may only contain `${credential:REF}` templates (for example `Bearer ${credential:MCP_TOKEN}`). New remote MCP servers are written with `enabled: false`; each device's `enabled` choice and OAuth grants stay local.
   - **Local change monitor** — watches `package.json`, `cordis.patch.yml`, credentials and selected folders
5. Click **验证连接** / **保存并连接**.

Sync selections are stored locally in `$DSH_HOME/state/synchub/panel-<profile>.json` (0600); the token and any saved credential-sync passphrase are never written to the repository, logs, sync items or server. If a newly auto-installed plugin carries config overrides, those config entries join sync on the next adapter reload/DSH restart.

## Sync behavior

- One WebSocket per profile carries both RPC sync (`pull`, `push`, `push_batch`, `snapshot`, read methods) and realtime events (`ready`, `change`, `conflict`, `conflict_resolved`).
- No HTTP polling. On disconnect the adapter reconnects with exponential backoff and catches up from its saved cursor.
- Cursor expiry automatically falls back to a paginated snapshot resync.
- Local changes trigger a sync tick; remote events trigger one too.
- Concurrent changes use server-side CAS revision checks. Config overrides use three-way merge; folders use whole-snapshot conflict records that block writes until resolved in the SyncHub console.
- Each allowlisted skill is one item `synchub/skills/<name>` and each MCP server is one item `synchub/mcp/<name>`. Different skills/servers therefore merge independently; edits to different files in the same skill auto-merge, while same-file/delete-vs-edit or MCP conflicts remain manual.
- A device token revocation or rotation closes its live WebSocket immediately.

For the full as-built architecture, plugin state machine, data model, verified scope and open questions, see [docs/TECHNICAL_ROUTE.md](./docs/TECHNICAL_ROUTE.md).

## Folder snapshots

Each selected folder is stored as one opaque item `synchub/folders/<name>` (default name = directory basename, duplicate names get `-2`). A snapshot is canonical JSON with relative POSIX paths, sizes, SHA-256 and base64 file contents.

Limits and exclusions:

- max 2000 files, max 1 MiB per file, max 2 MiB total raw content per folder
- skipped: symlinks, `node_modules`, `.git`, `sessions`, `attachments`, `dsh-runtimes`, `electron-user-data`, `logs`, `cache`, `recovery`, `repos`, `state`
- skipped files: `.credentials.yaml`, `pairing.json`, `.env`, `.DS_Store`, `Thumbs.db`
- deleting removes only files that were present in the previous base snapshot and disappeared remotely; unrelated files added by the user are kept

Folder contents are uploaded as opaque bytes protected by TLS, not client-side encrypted. Do not add folders containing secrets you do not want stored on the SyncHub server.

## Local monitor and logs

- Local monitor: compares local `fs.stat` snapshots (profile files + selected folders) about every 0.9 s, debounces 0.8 s, then triggers a sync only if something changed. It is local filesystem monitoring, not network polling.
- Sync log: stored locally at `$DSH_HOME/state/synchub/sync-log-<profile>.jsonl` (append-only JSONL, 0600). Up to 5000 normal + 1000 error records; oldest non-error entries are evicted; cleared by the UI clear action. Logs are never uploaded.
- The full log view is available from the sidebar **同步记录** entry. Startup/completion notices appear briefly at the top-right of the DSH window (`开始同步` / `同步完成`).

### 0.8.2: automatic reconnect is not an error

- The first WebSocket interruption of an outage is recorded as a neutral blue **信息** `连接暂时中断` (`status: "info"`), not a red error; repeated reconnect attempts during the same outage do not add more records.
- On reconnect the log records `实时连接已恢复` (or `实时连接已建立` for the initial connection) as information.
- If an event-driven sync tick fails only because the transport is reconnecting, it is deferred silently and not counted in the summary failures or in `错误`; fatal auth/token failures and real sync failures keep their error status.
- Existing local history is normalized when reloaded: old `connection / 连接断开 / status=error` rows become neutral `连接暂时中断` entries, so the error counter no longer includes historical reconnect blips. The original JSONL file is compacted normally by the existing retention flow.
- Tests: `npm test` (Node built-in test runner) covers transient-error classification and legacy log normalization.

### 0.8.3: safe automatic merge for plugin-inventory conflicts

- A `synchub/plugins` conflict is now first inspected as a three-way change (base / remote / local candidate), bundle by bundle, instead of immediately asking the user to pick one whole snapshot.
- Automatically merged:
  - edits to different plugin bundles;
  - one-sided updates/removals where the other side is still at the base;
  - version-only upgrades of the same bundle when both sides changed it, the enabled flag is unchanged, and the source stays the same registry package or Git repository (higher valid semver wins).
- The merged inventory is submitted as the next revision with `resolves_conflict_id`, so the server conflict closes and local profiles converge through the normal `applyRemote` path (including remote-only plugin updates).
- Still manual conflicts: enabled/disabled toggles against another edit, switching source/repository, removal-versus-edit, concurrent differing additions, malformed/absent snapshots, or when the local profile drifted after the candidate was captured. No server or cloud changes are required; the existing conflict API already returns base/remote/candidate and accepts the resolving push.
- Tests: `npm test` covers the real 0.8.2 version-upgrade conflict as well as independent merges, semver upgrades, unsafe cases, publishing the merged revision, applying remote-only updates and keeping ambiguous conflicts open.

### 0.9.1: allowlisted Skills and non-secret MCP definition sync (DSH 0.4 compatibility)

- **Skills**: new opt-in allowlist in Settings → SyncHub. Scans only user roots (`~/.dsh/skills`, `~/.agents/skills`), snapshots each allowed directory bundle (`<name>/SKILL.md` + non-hidden resources) or flat `<name>.md`, and stores it as `synchub/skills/<name>`. Limits: 200 files / 512 KiB per file / 2 MiB raw per skill. Symlinks, hidden files, oversize/invalid snapshots are rejected or the skill is skipped with a warning. Independent file edits inside one skill auto-merge; same-file edits, deletion-vs-edit and format conflicts remain manual.
- **MCP**: new opt-in allowlist for `mcp-manager.config.servers`, written back through the official `configEditor` and `include:mcp-manager` entry. Only portable definitions sync (`synchub/mcp/<name>`): env/headers must contain `${credential:REF}` templates; literal values, `cwd`, `oauth`, absolute command paths, unknown fields and suspicious URL secrets keep a server local-only (skipped, not truncated). Remote new servers are created disabled; existing enabled flags stay per-device. Independent MCP servers merge automatically; same-server edits stay manual.
- **DSH 0.4.0-rc.1 compatibility**: widened `engines.dsh` to `>=0.3.0-rc.4 <0.4.0 || >=0.4.0-rc.1 <0.5.0`. The explicit second arm is required because SemVer excludes `0.4.0-rc.1` from a plain `<0.5.0` range (verified with semver; 0.9.0 had the wrong range and was superseded by 0.9.1). Verified ConfigEditor contract (`configuration/edit`), MCP manager config shape and skill filesystem roots on the updated client. The DSH 0.4 upgrade guide index has no changes to the services this bundle injects (ConfigEditor / pluginManager / client settings slot); `configEditor` still exposes the same methods.
- Tests: 16 tests pass, including skill snapshots/limits/merge/conflict engine and MCP sanitisation/apply/enable-preservation/skip-secret-cases.

### 0.9.2: new plugins installed while DSH is running are synced immediately

- Root cause: with `plugins.autoInstall` enabled, `PluginSyncEngine` captured the installed portable plugin names only once when the Host composed the bundle. A plugin installed later (for example through DSHmarket) was excluded by `snapshotLocal()` even though the 800 ms/local watcher fired sync cycles. The snapshot stayed equal to its old baseline, so the UI repeated “同步完成 (增量) 无内容变更” and nothing was pushed.
- Fix: `PluginSyncEngine.refreshAllowlist()` now consults `pluginManager.listBundles()` on every local/remote reconciliation and extends the managed allowlist with currently installed, portable, profile-scoped third-party bundles when autoInstall is on. Explicit allowlists without autoInstall stay authoritative. Removed/uninstalled names remain tolerated and are not written into the manifest.
- Test: 17 tests pass, including a regression where `beta` is installed after the engine was constructed; the next tick publishes both alpha and beta against the previous revision.

## Configuration reference

The bundle inserts a `synchub-dsh` row with these defaults (normally set through the settings panel):

```yaml
serverUrl: ''
workspace: ''
tokenEnv: SYNCHUB_DSH_TOKEN
entries: []
plugins:
  enabled: false
  allow: []
  autoInstall: true
credentials:
  enabled: false
  path: ''
  passphraseEnv: SYNCHUB_CREDENTIALS_PASSPHRASE
  passphrase: ''
folders: []
skills:
  enabled: false
  allow: []
mcp:
  enabled: false
  allow: []
watch: true
```

`tokenEnv` is only a fallback when no token was saved through the panel. `intervalMs` is kept for backward compatibility; event-driven mode does not poll on an interval.

## Security notes

- The device token is stored only in the local 0600 panel file (or the configured environment variable) and is passed to SyncHub in HTTPS / WebSocket handshake headers; token subprotocol auth avoids URLs.
- Config entries may contain sensitive values: do not put secrets in synced override entries. Use the encrypted credentials file option for `.credentials.yaml`.
- Credential sync uses a shared passphrase (environment variable first, otherwise the locally saved panel value). DSH's local `.credentials.yaml` is plain text protected by OS user permissions; the passphrase adds end-to-end encryption for the cloud copy, not encryption at rest on this device. Without a passphrase the credential engine is skipped and existing local credentials are untouched.
- There is no smooth passphrase rotation yet: if `synchub/credentials` already exists encrypted with an old passphrase, changing the passphrase directly makes decrypt fail and blocks credential sync. Delete the remote `synchub/credentials` item first, then set the same new passphrase on every device and upload again. Use a high-entropy passphrase (at least 16 random characters recommended).
- Folder sync is intentional mirroring; review the selected folder and the exclusion list before enabling it.
- Skills are prompt/instruction bundles and can include scripts/resources; only allowlist skills you trust and review remote changes. Skill sync never reads project/built-in/plugin-bundled roots.
- MCP definitions can start local processes or connect to remote services. Sync is opt-in and excludes literal secrets/local-only fields; new remote MCP servers stay disabled until enabled on that device. Do not move tokens into literal env/header values; use DSH `${credential:REF}` templates and the local credential store.
- Auto-install runs third-party plugin code from the remote `synchub/plugins` manifest when `plugins.autoInstall` is on. Only enable it when you trust every device/token that can write the workspace.
- The server never receives credentials in plaintext when credential sync is used (AES-256-GCM + scrypt envelope).

## License

MIT. See [LICENSE](./LICENSE).
