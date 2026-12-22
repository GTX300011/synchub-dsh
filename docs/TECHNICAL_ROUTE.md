# DSH 插件同步技术路线（As-Built）

> 版本基线：`synchub-dsh@0.8.1`（本地源码包名仍为 `@synchub/dsh`）
> 更新：2026-12-22
> 目标：让 DSH 的“系统配置 + 插件安装/启用状态 + 插件配置”像 VS Code Settings Sync 一样跨设备同步；新设备能按远端插件清单自动补齐插件。

本文记录**现在已经实现并跑通的路线**，同时单独列出**尚未验证或仍有不确定性的问题**，避免把设计意图当成已验收事实。

---

## 1. 产品目标与边界

### 1.1 要同步什么

| 层级 | 内容 | 说明 |
|---|---|---|
| 系统配置 | DSH 官方 `@deepseek-ai/*` 的配置 override | 默认模型、对话界面、设置页面、账号与引导、Agent 预设、自定义模型提供方、电脑操作等 |
| 插件状态 | 已安装、`availability=profile`、可移植来源的第三方 bundle | 安装/卸载、版本、启用/停用 |
| 插件配置 | 归属于第三方插件的 `cordis.patch` override | 例如 `opencode-go` 归到 `dsh-opencode-go`，不再放在系统配置区 |
| 凭据（可选） | `.credentials.yaml` 端到端加密后同步 | 需要各设备设置同一个共享口令；可在 SyncHub 设置页输入并仅保存本机，或由 `SYNCHUB_CREDENTIALS_PASSPHRASE` 环境变量提供（环境变量优先） |
| 自定义文件夹（可选） | 用户选择的目录，按整目录快照同步 | 有文件数/大小限制、排除名单、整快照冲突保护 |

### 1.2 明确不承诺的内容

- 不同步 DSH 的会话、附件、`state`、缓存、日志或插件运行时数据（例如 `dsh-chrome-use` 的 `pairing.json`、`port.json`、截图）
- 不同步官方 `@deepseek-ai/*` 插件自身的安装状态
- 不允许自动安装适配器自己（`synchub-dsh` / 本地源码的 `@synchub/dsh`）
- 不接受 `file:`、`link:`、`workspace:`、绝对路径等仅本机存在来源的插件
- 不做插件运行时数据的通用自动发现/迁移；用户若需要，只能通过“自定义文件夹”显式选择
- 插件配置中的环境变量**值**不同步；`opencode-go` 只同步 `apiKeyEnv` 等环境变量名和账号元数据
- 服务端 SyncHub 是私有项目，不包含在公开插件仓库中，也不随本文档开源

### 1.3 与 VS Code Settings Sync 的对应关系

| VS Code | SyncHub DSH 适配器 |
|---|---|
| Settings / Keybindings 等配置 | 系统配置复选框（DSH 官方配置） |
| Extensions 列表 | 插件列表（`synchub/plugins` 清单） |
| 扩展安装/启用 | 通过官方 `pluginManager` 安装、启停、升级 |
| 新设备按账号自动装扩展 | `plugins.autoInstall`：按远端清单自动补装缺失插件 |
| 扩展自己的设置 | 归属到该插件的配置 override，随插件复选框一起同步 |
| 账号同步的冲突/版本机制 | 服务端 revision + CAS + 显式冲突解决 |

---

## 2. 总体架构

```text
┌──────────────────────────── DSH Desktop / Profile ────────────────────────────┐
│                                                                               │
│  Client UI (client.js)              Host plugin (index.mjs)                   │
│  Settings → SyncHub                 · 读取/保存 panel 文件                     │
│  · 系统配置复选框                   · 枚举 configEditor.configuration()         │
│  · 插件复选框/自动安装开关          · 构建 effectiveEntries / plugin allowlist  │
│  · 凭据、文件夹、本地监测            · 启动 SyncEngine / PluginSyncEngine      │
│  · 同步记录整页                     · CredentialsSyncEngine / FolderSyncEngine  │
│  · 启动/完成 toast                  · LocalWatcher（本地 stat 快照）            │
│         │ Host WS 控制接口（127.0.0.1）                                       │
│         ▼                                                                     │
│  SyncHubClient (client.mjs)  ◄──────── 单条 WebSocket（synchub.v1）───────────┐ │
│                                                                               │ │
│  State: $DSH_HOME/state/synchub/dsh-<profile>.json     (cursor/base/conflict) │ │
│  Panel: $DSH_HOME/state/synchub/panel-<profile>.json   (0600，含设备令牌)      │ │
│  Logs:  $DSH_HOME/state/synchub/sync-log-<profile>.jsonl (本机落盘)            │ │
└───────────────────────────────────────────────────────────────────────────────┘ │
                                                                                  │
                          ┌───────────────────────────────────────────────────────┘
                          ▼
             SyncHub Server（私有部署，不在本仓库）
             · Workspace 内通用 opaque item：key / revision / payload / deleted
             · 单条 WebSocket 内完成 RPC + 实时事件
             · CAS push：baseRevision + mutationId → accepted / conflict
             · 冲突记录（base / current / candidate）、管理台解决
             · 设备令牌、撤销/轮换、在线客户端、历史版本
```

### 2.1 为什么是“服务端通用 item + 客户端解释”路线

- 服务端只保存并且 CAS 同步不透明的 JSON/text item；插件清单、凭据密文、文件夹快照都是普通 item。
- 这样不需要为每种插件数据结构改服务端表结构；冲突、历史、审计仍统一在服务端管理台处理。
- 插件语义只在 DSH 适配器内实现：哪些 bundle 可管理、哪些 isPortable、manifest 如何规范化、怎么调 `pluginManager`。

### 2.2 传输路线

- 同步只走一条 WebSocket：`pull`、`push`、`push_batch`、`snapshot`、`get_item`、`get_revision`、`list_revisions`、`list_conflicts`、`get_conflict`、`ping` 都是 WS RPC。
- 事件驱动：`ready` / `change` / `conflict` / `conflict_resolved` 触发对应引擎 tick；**没有 HTTP 同步轮询**。
- 断线重连从 `state.cursor` 追赶；cursor 过期时用分页 `snapshot` 重建 allowlist。
- REST 只用于身份/连接校验、管理台与冲突处理等非同步主链路。

---

## 3. 数据模型

### 3.1 Workspace item 一览

| key | 类型 | 产生方 | 说明 |
|---|---|---|---|
| `<entry-id>` | 配置 override payload | SyncEngine | 例如 `ui-chat`、`opencode-go`；按 allowlist 同步 |
| `synchub/plugins` | canonical JSON manifest | PluginSyncEngine | 见 3.2 |
| `synchub/credentials` | 加密 envelope | CredentialsSyncEngine | 只有开启凭据同步时存在 |
| `synchub/folders/<name>` | folder snapshot JSON | FolderSyncEngine | 默认 name=目录 basename；重名加 `-2` |

配置 override 的 payload 语义：`present: true + state` 表示有本地 override；`present: false` 表示恢复继承/删除 override。key 的 payload 同时作为三路合并的 base。

### 3.2 插件清单 `synchub/plugins`

```json
{
  "v": 1,
  "bundles": [
    {
      "name": "dsh-opencode-go",
      "source": "dsh-opencode-go@0.7.5",
      "version": "0.7.5",
      "enabled": true
    }
  ]
}
```

- 按 `name` 排序并固定字段顺序，生成 canonical JSON；用 `sha256:<hex>` 作为 `contentHash`。
- `MAX_BUNDLES = 200`，`MAX_MANIFEST_BYTES = 256 KiB`。
- 名称规则：`NAME_RE` 允许 scope/非 scope 包名；`allowedBundleName` 额外拒绝自身包名和 `@deepseek-ai/*`。
- 来源规则 `isPortableSource`：拒绝 `file:`、`link:`、`workspace:`、绝对路径、`./`、`../`、`~/`、Windows 盘符路径；允许 npm registry 版本/标签、git、https tarball 等可移植 spec。
- 空清单 `bundles: []` 也是合法状态（可能代表远端无第三方插件）。

### 3.3 本地状态

`$DSH_HOME/state/synchub/dsh-<profile>.json` 约含：

```text
version, serverUrl, workspace, profile, cursor,
entries: { [entryId]: { serverRevision, basePayload, baseHash, conflict } },
deferred: { ... 失败重试信息 ... },
plugins: {
  baselineHash, baselineRevision,
  conflictId, pending, retryAt
}
```

- 该文件保存 merge base，删除它会失去冲突判断依据；不要纳入自定义文件夹同步。
- `panel-<profile>.json` 保存面板设置与设备令牌（0600）；`sync-log-<profile>.jsonl` 保存本机同步日志（0600，最多 5000 普通 + 1000 错误；文件约 12000 行时压缩）。
- 日志在本机落盘后，适配器重载/DSH 重启可恢复；更早的纯内存日志版本无法恢复。

---

## 4. 配置项：系统配置与插件配置的拆分

### 4.1 分类规则

- 系统配置 = owner 为 `@deepseek-ai/*` 的 entry。固定暴露的 7 个常用项：
  `agent-default-model`、`ui-chat`、`ui-settings`、`ui-settings-account`、`agent-preset-registry`、`llm-pi-ai`、`ui-cua`。
- owner 来自 `configEditor.configuration()` 中 `info.entry.options.name`。
- 第三方插件配置 = owner 非 `@deepseek-ai/*` 的 entry；通过 `PLUGIN_CONFIG_OWNERS` 为已知项提供兜底映射（目前 `opencode-go → dsh-opencode-go`），即使插件暂时不可用也能归类。
- 历史格式兼容：`current.entries` 只保留系统项；旧面板文件里的 `opencode-go` 会被迁出 entries，改由插件选中态派生。

### 4.2 选择语义

```text
effectiveEntries(settings) =
  selectedSystemEntries
  ∪ { profile override entries owned by selectedPluginNames }
```

- 系统配置复选框只控制官方 entry；即使没有第三方插件、没有 override，这 7 项也始终显示。
- 插件复选框勾选 = 同步该插件的：
  1. `synchub/plugins` 中的安装/版本/启用状态
  2. 它拥有的配置 override（自动包含，不需要单独再勾配置项）
- `plugins.autoInstall = true`（默认）时：
  - `selectedPluginNames = union(已安装可移植第三方插件, plugins.allow)`，即所有已安装可移植第三方插件都被视为选中；
  - UI 插件复选框灰显并勾选；取消自动安装后才能逐项选择；
  - 远端 `synchub/plugins` 中新出现、本机没有的可移植第三方插件会被自动安装；
  - 官方包、自身包、本地来源仍被 `allowedBundleName` + `isPortableSource` 拒绝。
- `plugins.autoInstall = false` 时回到白名单模式：只有本机 `plugins.allow` 中的插件会被管理/发布，远端清单出现白名单外 bundle 时拒绝并告警。

### 4.3 配置冲突规则（SyncEngine）

- 每个 entry 独立做三路合并：base（上次 accepted 的 payload）、local（当前 profile override）、remote（服务端当前 item）。
- 新设备/无 base：
  - 本地没有 override → 直接采用远端 override（B 拿到 A 的配置）；
  - 本地已有 override 且与远端不同 → 记录服务端冲突，**不覆盖本地、不覆盖远端**，该 entry 阻塞；
  - 两边 payload 相同 → 直接接受为基线。
- 已有 base 且本地未改 → 采用远端；本地改了而远端未改 → 推送本地；
- 两边都改：不同字段可自动合并；同字段/不可合并差异 → 冲突并阻塞；
- 冲突通过管理台解决（保留远端 / 采用本地候选 / 手动合并）后，WebSocket `conflict_resolved` 驱动收敛。
- 首次本地先推、远端已存在时同样进入冲突保护，不会用本地默认值静默覆盖已有远端配置。

---

## 5. 插件同步状态机

### 5.1 组件与 API 边界

`plugins.mjs` 只通过 DSH 官方 `pluginManager` 服务做变更，不直接改 profile 的 `package.json` / `node_modules` / 锁文件：

| 操作 | 官方调用 |
|---|---|
| 列出 bundle | `pluginManager.listBundles({ names })` |
| 安装 | `pluginManager.installBundle(source, { enabled })` |
| 启停 | `pluginManager.setBundleEnabled(name, enabled)` |
| 升级 | `pluginManager.updateBundle(name, version, options)` |
| 卸载 | `pluginManager.removeBundle(name)` |

`PluginSyncEngine` 持有：

- `allow`：本设备管理的 bundle 名称集合（autoInstall 模式下可从远端清单扩展）
- `autoInstall`：是否接受远端清单里未在本地 allow 的第三方可移植插件
- `state.plugins`：基线 hash/revision、冲突 id、pending 操作、重试时间
- `client`、`pluginManager`、`logger`、事件驱动开关

### 5.2 一次 tick 的流程

```text
tick()
  ├─ readRemote(): client.getItem('synchub/plugins')
  ├─ parseRemote(snapshot)
  │    · 校验字节上限/JSON/v/数组长度/name/source/version/enabled
  │    · allowAny = autoInstall 时允许远端不在本地 allow 的合法第三方可移植 bundle
  │    · autoInstall 时把远端 bundle name 并入内存 allow（使后续 snapshot/apply 能收敛）
  │    ├─ 无效 → 告警并忽略（warnOnce），不覆盖本地
  │    └─ 有效 → 进入 reconcile
  └─ reconcile()
       ├─ 本地/远端均无 → 保存空基线
       ├─ 本地有、远端无 → 按需要发布本地 manifest（baseRevision=0 或当前基线）
       ├─ 远端有、本地无 → 以远端为基线并应用（autoInstall 时含缺失安装）
       └─ 两边都有：
            ├─ 本地基线干净 → 应用远端（安装/更新/启停/卸载）
            ├─ 本地有变化 → 尝试按基线上传；CAS 冲突 → 记录冲突并阻塞
            └─ 冲突未解决 → 不覆盖；读取管理台解决结果后收敛
```

### 5.3 远端应用（`applyRemote`）

1. `desired = Map(remote.bundles)`
2. `listBundles({names: allow})` → 只管理 `installed === true && availability === 'profile' && isPortableSource` 的 bundle
3. 对远端存在而本地缺失：`installBundle(bundle.source, { enabled: bundle.enabled })`
4. 对本地存在但远端无：`removeBundle(name)`（仅 managed 集合内）
5. 启用状态不同：`setBundleEnabled(name, enabled)`
6. 版本不同且可更新：`updateBundle(...)`（受 PluginManager 不降级等语义约束）
7. 每次变更检查 `application`（`applied` / `restart-required` / `failed` 等）；`restart-required` 记录日志，等待 DSH 重启生效
8. 应用完成后重新快照本地 manifest，校验 hash 与远端一致；不收敛则进入失败/重试路径，而不是把失败状态推回远端

### 5.4 冲突与重试

- 远端/本地同时变化通过 `synchub/plugins` 的 CAS 保护：冲突时服务端保留 `base/remote/candidate`，本地 manifest 不被强推，等待管理台解决。
- 失败（npm/网络/安装失败/不收敛）不反推本地状态；约 30 秒冷却后重试并记录日志。
- 整个 manifest 是一个 item：两台设备同时改**不同插件**也可能在 manifest 层产生整条 CAS 冲突，需要管理台解决；目前没有拆成每插件一个 item 的细粒度控制。

### 5.5 新设备首次接入（autoInstall 开启）

```text
B 安装 synchub-dsh 并配置 token/workspace
        │
        ▼
读取 synchub/plugins（来自 A）
        │  autoInstall=true：接受远端清单中的可移植第三方 bundle
        ▼
PluginManager 安装缺失插件 / 对齐版本与启停
        │
        ▼
内存 allow 扩展并重新快照 → 与 remote 收敛
        │
        ▼
B 的配置同步条目：没有本地 override 的插件配置 → 采用远端
        已有不同的本地 override → 产生冲突，不静默覆盖
```

已知时序细节：自动安装的新插件如果带配置 override，其配置项**要等适配器下一次重载或 DSH 重启**才会进入 `effectiveEntries` 并参与配置同步；安装/启用状态本身在本次接入中生效。

---

## 6. 凭据、文件夹、本地监测与日志（简要）

### 6.1 凭据

- `.credentials.yaml` 先用共享口令做端到端加密（scrypt + AES-256-GCM）再上传 `synchub/credentials`；服务端只见密文。
- 口令来源优先级：`credentials.passphraseEnv` 指向的环境变量（默认 `SYNCHUB_CREDENTIALS_PASSPHRASE`）> Settings → SyncHub 的密码输入框保存的本地口令。两者都没有时显示「未设置加密口令」并跳过凭据同步。
- 面板口令只保存在本机 `panel-<profile>.json`（0600）的 `credentials.passphrase`；不会出现在 status/catalog 响应（只返回 `passphraseSet`/`passphraseSource`）、不会写日志、不会进入同步或云端。勾选凭据后可在面板输入、替换；有「清除」按钮保存后清除本机保存值。
- 每台设备必须使用相同口令；缺失/错误只阻塞该条目，不覆盖本地文件。口令和 `.credentials.yaml` 都在本机明文存储（文件权限/OS 用户隔离）；SDK 的加密只保护云端传输与服务端存储。
- 冲突/删除/损坏密文均不会覆盖本地凭据；需要管理台解决。
- 当前开发机已开启凭据同步并配置了面板口令；2026-12-22 18:08 凭据文件已加密上传并收到 ACK（`synchub/credentials` r1/seq #21）。跨设备解密/写入尚未实机验收。
- 口令轮换尚未实现：远端已有旧口令加密的 `synchub/credentials` 时，直接改口令会导致解密失败并阻塞凭据同步。需要先在管理台删除远端该条目，再在所有设备改成同一新口令重新上传；或恢复旧口令。开发机当前口令仅 6 位，安全性偏弱，跨设备使用前建议改成至少 16 位随机口令并重新发布密文。

### 6.2 自定义文件夹

- 每个文件夹对应 `synchub/folders/<name>` 整快照（相对路径 + base64 + sha256），不是逐文件 item。
- 限制：2000 文件、单文件 1 MiB、总原始内容 2 MiB；跳过 symlink/运行时目录/敏感文件名。
- 删除只清理上一版 base 中存在、远端已移除的文件；用户新加入的文件不删除。
- 文件夹冲突是整快照冲突，解决前阻塞写入。
- 目录内容按 TLS 保护传输，不做客户端加密；不要把含密钥的目录加入同步。

### 6.3 本地变化监测

- 监测 profile 的 `package.json`、`cordis.patch.yml`、启用的凭据文件和用户选中的文件夹。
- 当前 Windows + Node v24 环境里 `fs.watch` 会触发 libuv 断言崩溃，因此改用本地 `fs.stat` 快照对比：约 0.9 秒一轮，0.8 秒防抖，检测到变化才触发同步。
- 这是**本地文件监测**，不是 SyncHub HTTP 轮询；网络侧仍然只有 WebSocket。
- 局限：不是内核事件驱动，有约 1–2 秒延迟；大目录会有 stat 开销（不过文件夹同步本身已有 2000 文件上限）。

### 6.4 本地日志

- `sync-log-<profile>.jsonl` 追加写，0600；上限 5000 普通 + 1000 错误；文件行数超过约 12000 时压缩为当前保留记录。
- 日志内容包括连接断开/重连、同步开始/完成、配置/插件/文件夹发送与 ACK、冲突与失败；不包含配置正文或令牌。
- 设置页只保留同步设置；日志在左侧「同步记录」整页查看。
- 每次 WebSocket 连接断开都会记录一条（包括服务器自动部署重启造成的断开），因此短时间可能看到多条「连接断开」错误；这是已知的日志噪音问题，不是同步失败。

---

## 7. 传输、安全与分发

### 7.1 认证与传输

- 设备令牌通过 `synchub.token.<token>` WebSocket 子协议传递，不放 URL；建议 HTTPS/WSS 反代终止 TLS。
- 设备撤销/轮换后服务端立即关闭 WS（`TokenRevoked` / `TokenRotated`）；工作区删除会断开设备。
- 管理台在线客户端只统计 WS 连接；最近一小时连接过的设备单独列出。
- 本地 Host 控制接口只监听 loopback WebSocket，有 Origin 校验；面板不通过 HTTP 轮询。

### 7.2 插件自动安装的安全边界

- `autoInstall=true` 等价于“信任任何能写该 workspace `synchub/plugins` 的设备”。拿到设备令牌或管理权限的人可以让其他设备安装任意可移植第三方包。
- 现有安全限制只防止官方包/自身包/本地路径来源被远端利用；不校验插件签名或维护者身份。
- 建议：设备令牌按设备创建并随时撤销；不要共享 token；workspace 只给可信设备写权限。
- 安装只走官方 `pluginManager`；构建脚本是否执行、`approvedBuilds` 等由 DSH 侧决定；自动安装失败会重试/记录。

### 7.3 分发路线

| 渠道 | 状态 |
|---|---|
| SyncHub 源码仓库（私有） | `adapters/dsh` 为适配器源码；服务端私有 |
| 公开 GitHub 仓库 | `GTX300011/synchub-dsh`，只包含适配器；tag `v0.8.1` 对应最新公开提交；MIT License |
| npm | 公开包 `synchub-dsh@0.8.1`（未 scope；`@synchub` scope 不在当前 npm 账号下） |
| GitHub Release | `v0.8.0` 已发布，说明含 npm/下载链接；`.tgz` 二进制附件因自动化文件选择限制尚未作为 Release asset 上传。`v0.8.1` 需同步创建 Release 并替换下载链接 |

- 公开仓库的包名是 `synchub-dsh`；SyncHub 源码里的开发包名仍是 `@synchub/dsh`。同步到公开仓库时需要同步修正：`package.json`、`cordis.patch.yml` 的 name、`client.js` 模块 id、`SELF_BUNDLE_NAME`，并去掉生产域名/本机路径。
- 本机已从 link 本地版切换到 npm `synchub-dsh` 并验证在线；开发源码仍需通过同步脚本/手工复制到公开仓库，尚未做自动发布流水线。
- npm 发布需要安全密钥/2FA：`npm publish --registry=https://registry.npmjs.org/ --auth-type=web`；首次发布会先出现 `0.0.0-stage` 占位，处理完成后才变为正式版本。

---

## 8. 已验证 / 仅单测 / 未验证

### 8.1 已验证（本机实机）

- 适配器单测：35 项通过（sync/plugins/secrets/control/panel/client/payload/log/folders/watch/credentials-settings）。
- 系统配置 7 项与插件 4 项（后增至 5 项含 `dsh-hot-reloader`）分类正确；`opencode-go` 归入 `dsh-opencode-go`。
- `autoInstall=true` 设置可保存、面板可显示；插件复选框随自动安装开关联动。
- `dsh-opencode-go` 配置 `opencode-go` 在插件选中时仍能正常同步；服务端现存 live key 未丢失。
- 本地开关/自动安装切换后 DSH 在线，同步摘要与插件清单 ACK 正常。
- 同步日志落盘、重载插件与服务器自动部署重启后日志保留。
- 文件夹同步与本地监测曾用临时目录做过端到端验证（新增/修改文件发布、watcher 触发、远端 revision 前进），临时文件夹已清理。
- 公开仓库、npm 0.8.0 发布、本机切换到 npm 包均已验证。
- 凭据口令面板输入：本地保存、留空保持、清除、环境变量优先、不上传且不出现在 API 响应中，已通过单测；UI 输入框与警告提示已实机验证。
- 凭据文件实际加密上传与 ACK 已在开发机验证（单一设备）；跨设备解密写入未验收。
- Windows 上 `fs.watch` 崩溃、改用 stat 监测的结论来自实机复现。

### 8.2 仅单测覆盖

- `autoInstall` 接收远端不在 allowlist 的合法插件并调用安装、扩展 managed 集合：用 FakeManager/FakeServer 测过。
- 插件安装/更新/卸载/启停/冲突/失败重试/快照拒绝非法 manifest：模拟官方 `pluginManager` 契约。
- 插件配置自动归组、三路合并、首次冲突保护：单测覆盖了 SyncEngine 的部分路径，归组逻辑主要在实机 catalog 验证。

### 8.3 尚未验证 / 不确定的问题

1. **全新设备 + 真实 npm 插件自动安装**：目前只用 FakeManager 单测；尚未在空白 profile 上实测“只装 `synchub-dsh` → 自动装 4/5 个第三方插件”的完整过程（含构建脚本、pnpm 策略、DSH 激活时机）。
2. **自动安装后插件配置的生效时机**：新插件自带配置 override 要等适配器重载/DSH 重启才纳入 `effectiveEntries`；未验证是否会影响 DSH 本次启动中的插件激活。
3. **插件版本降级**：依赖 `pluginManager.updateBundle` 的不降级语义；远端版本更旧时可能无法对齐，需要人工处理；尚未实机验证。
4. **多设备并发修改不同插件**：manifest 是单个 item，CAS 冲突可能是整条清单级；管理台解决体验尚未实机演练。
5. **自动安装的信任边界**：任何能写 workspace 的设备令牌都可让其他设备执行第三方插件安装；是否增加签名/来源白名单/管理员审核尚未决定。
6. **自更新**：适配器自己永远被排除在自动安装之外；如何安全地自动更新 `synchub-dsh` 尚未实现。
7. **插件运行时数据**：只同步安装状态 + 配置 override；`dsh-chrome-use` 的配对、`dsh-pet` 等插件自己的数据目录不自动同步，也不应该盲同步。
8. **新设备未预装插件时的选择**：关闭 `autoInstall` 后，面板只列本机已安装插件；尚未提供“从远端清单里选择未安装插件”的 UI。
9. **`dsh-hot-reloader` 自动纳入**：切换 npm 后本机已有 5 个可移植插件，autoInstall 默认把 `dsh-hot-reloader` 也纳入；这是按设计行为，但是否希望默认同步所有已安装插件需产品确认。
10. **npm scope/包名**：`@synchub/dsh` 不在当前 npm 账号，公开包为 `synchub-dsh`；源码开发包名仍是 `@synchub/dsh`，存在双命名和同步漂移风险。
11. **DSH 版本兼容**：`engines.dsh` 写的是 `>=0.3.0-rc.4 <0.4.0`；后续 DSH 若调整 `pluginManager`/`configEditor`/`cordis.patch` API，需要重新验收。
12. **凭据同步跨设备验收与口令强度**：开发机已启用并完成一次上传/ACK，但第二台设备解密写入尚未实机验收；口令轮换需要先删除远端条目，无法平滑轮换；当前口令仅 6 位，建议改为高熵口令。面板口令保存在本机 panel 文件（0600），本地静态保护与 DSH `.credentials.yaml` 同属“同用户可读”级别；是否需要改用 Windows 凭据管理器/DPAPI 或系统钥匙串尚未决定。
13. **日志噪音**：每次断线（含服务器自动部署重启）都产生一条红色「连接断开」；尚未合并为单条 warning/重连成功提示。
14. **GitHub Release 二进制附件**：v0.8.0 Release 已发布，但 `.tgz` 未作为 Release asset 上传（自动化文件选择限制）；目前通过 npm tarball 直链提供下载。
15. **npm 后续发布自动化**：发布依赖安全密钥 WebAuthn 人工确认；尚未建立“推送 tag 自动发布 npm”的 CI。
16. **`dsh:refresh` / 客户端 HMR 与配置归组的边界**：实机切换插件源后 UI 是否总能即时刷新依赖 DSH 的 HMR；设置/目录读取在适配器重载后正常。

---

## 9. 推荐后续路线

1. **先补真实验收**：用全新 profile 装 `synchub-dsh`，验证远端自动安装 5 个插件及配置继承；记录 DSH 重启/激活时序。
2. **把插件配置纳入动态 entries**：让自动安装后无需重载即可同步插件配置（或明确重启提示）。
3. **改善冲突粒度**：评估 `synchub/plugins` 拆成 per-plugin item 或按插件合并，减少不同插件并发编辑冲突。
4. **完善自动安装信任模型**：设备令牌最小权限、来源/签名校验/管理员确认开关的取舍。
5. **降低日志噪音**：断线只记一条 warning，重连成功补一条 info；避免红色 error 误导。
6. **稳定发布流程**：源码 → 公开仓库同步脚本、版本号、tag、npm publish（WebAuthn）与 GitHub Release 附件上传自动化。
7. **明确产品默认值**：`autoInstall` 默认开启 vs 关闭；是否默认同步所有已安装第三方插件（尤其 `dsh-hot-reloader` 这类工具插件）。
8. **凭据/文件夹**：按需完善凭据端到端实机验收；文件夹同步当前是明文过 TLS，若用于敏感配置需增加客户端加密选项。

---

## 10. 关键文件索引

| 文件 | 作用 |
|---|---|
| `index.mjs` | 适配器 Host：配置读写、catalog 分类、effective entries/plugin 计算、startStack、SyncHub 控制 WS |
| `plugins.mjs` | 插件 manifest 规范化/校验、`PluginSyncEngine` 状态机、allowAny/autoInstall |
| `sync.mjs` | 配置 SyncEngine：拉取、推送、三路合并、冲突、cursor/snapshot、StateStore |
| `secrets.mjs` | 凭据加解密与凭据同步引擎 |
| `folders.mjs` | 文件夹快照扫描/应用与冲突引擎 |
| `watch.mjs` | 本地 stat 监测与防抖 |
| `sync_log.mjs` | 本机 FNS 风格日志存储 + JSONL 落盘 |
| `client.js` | Settings → SyncHub 面板、同步记录整页、左侧入口、toast |
| `client.mjs` | WebSocket RPC 客户端/SDK |
| `connect.mjs` | 连接校验、授权配置解析、TLS/实例校验 |
| `control.mjs` | 仅 loopback 的 Host 控制 WebSocket（status/catalog/verify/save/logs/…） |
| `test/*.test.mjs` | 35 项适配器单测 |
