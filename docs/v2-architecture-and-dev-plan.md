# CoveStack V2 架构设计与分阶段开发计划（RFC · V2.2 评审定稿版）

> 本文档整理自对 PR #4 的深度评审与多轮产品/架构决策，并已完成双模型独立交叉评审与结构性修订（V2.2）：拆解原 Phase 3 为「信任域内团队协作（3a）」与「信任域外跨机借用 CLI（3b）」，前置 `sandbox-exec` + Keychain 实验至 Phase 0，提前在 Phase 2 落库 `project_members` 与持久化租约锁，采用 Git Smart HTTP 替代自研文件同步，并明确拆分手机 TLS 与 Daemon E2EE 通道。

---

## 一、背景与 PR #4 评审结论

### 1.1 PR #4 概览
- **PR #4**：`feat: multi-model context relay, 1-link friend agent sharing, native Genie MCP & Apple minimalist UI`（`0xBennie:feat/remote-claude-api-genie-workbench` → `zzjianTHU:main`）
- **规模**：21 commits，净变更 **115 个文件（+17,695 / -2,892 行）**，包含 54 个品牌与 Tauri 图标二进制文件。
- **核心判断**：不直接整单 Merge PR #4，因为其中混入了自研 Agent Harness、基于 XML 伪造工具调用的好友分享、依赖 SSH/Tailscale 的中心托管协同，以及高 Token 消耗的逐轮切模型逻辑；改为**严格遵循轻量 CLI 编排壳原则，有选择地摘取干净能力，其余核心协同架构单独轻量化自研**。

### 1.2 PR #4 逐项处置决策

| 处置 | 模块 / 能力 | 说明与理由 |
|---|---|---|
| **保留 / 摘取移植** | `roles:updated` WS 实时推送 + `DELETE /api/roles/:id` | 增删改角色与推荐应用后前端秒级同步；保护总控 PMO 不可删除，迁移关联 `sessions`/`goals`（注：只读 `genie_list` 已在主干 `mcp/tools.ts:472` 实现，无需重复移植，仅保留在 `RunTokens` 白名单中）。 |
| **保留 / 摘取移植** | MCP 单次运行作用域令牌 `RunTokens`（`mcp/scope.ts`） | 每次执行签发一次性 `cove_run_*` token，在 `/mcp` 校验 `projectId`/`sessionId`/`goalId`/`allowedTools` 白名单，直接作为后续远程 MCP 代理权限底座。 |
| **保留 / 摘取移植** | `gemini.ts` 移除 `command(sed *)` 只读白名单 | 防止 `sed -i` 绕过只读权限写入文件。 |
| **保留 / 摘取移植** | `@auto` 自动构建校验（`delivery/engine.ts`） | `deployCommand === '@auto'` 时自动识别 `package.json`（`build`/`typecheck`）或 `Cargo.toml`（`cargo check`）。 |
| **保留 / 摘取移植** | 前端高价值独立体验打磨 | Finder/Codex 式侧边栏工作区目录树与归档 PMO 班次删除（`Sidebar.tsx`）、官方厂商 Logo（`EngineBrandIcon.tsx`）、Genie 工牌完整不截断展示（`RoleBadgeWall.tsx`）、单行分组下拉（`GlassSelect.tsx`）、WKWebView 顶部按钮 loading 重影修复。 |
| **保留并改进** | Apple 黑白灰极简主题 | **作为可选主题（`surfaceStyle: 'glass' | 'minimal'`）上线**，默认仍保留当前深蓝玻璃拟态与光晕背景。 |
| **保留并改进** | 三档傻瓜式交付配置（`DeliveryProfileView.tsx`） | 采用「本地确认合并 / 自动提 GitHub PR / 全自动闭环迭代」+ 3 个独立开关（高危 DB 拦截 / 自动清理分支 / `@auto` 自动编译验证）；**改进点：底部保留默认折叠的「高级选项」**（`githubRepo` / 自定义发布命令 / 预览 URL / 健康检查 URL），切换档位时绝不清空已有高级字段。 |
| **明确拒绝** | `api-engine.ts` 直连 API 自研 Agent Harness（+1,497 行） | 违背“只做轻量编排壳、不自研 Agent Harness”红线；若要接 API Key，改为自动探测并配置为原生 CLI 分身。 |
| **明确拒绝** | `peer-bridge.ts`（`cove://agent/...` XML 伪工具共享） | 强依赖自研 Harness，且在 Prompt 中塞入 `<cove_tool_calls>` 调原生 CLI，存在读取分享者本机敏感文件风险。 |
| **明确拒绝** | `ssh-worker.ts` / `remote-runner.py` / `collaboration.ts` 等 | 依赖 SSH/Tailscale 与中心托管发布模式，与“零 Tailscale、借好友 CLI 改本地 Worktree、双向只读观察”目标不符。 |
| **明确拒绝** | 输入框手动逐轮 `engineOverride` + 15,000 字符历史重灌 | 击穿 Prompt Cache、丢失代码文件读取/报错真实上下文、导致 Token 成本翻 2–3 倍，且与 `@Genie` 多角色心智打架。 |
| **明确拒绝** | MCP 写工具 `genie_upsert` / `genie_delete` | 防止模型擅自改乱用户调教好的 Genie 角色与提示词。 |
| **暂缓（待定稿）** | 54 个 Tauri 图标套件覆写（commit 05，~8.7MB） | 暂不合入大体积二进制，待 PR #4 图形标与现有 `CS` 字母标（`packages/web/public/covestack-logo.svg`）结合定稿后再统一生成。 |

### 1.3 Review 中在 PR #4 发现的具体 Bug 与隐患（移植时需规避或修复）
1. **`resolveWorkspacePath` 逻辑运算符 Bug（`api-engine.ts`，虽然不合并该文件但引以为戒）**：四个路径逃逸检查使用了 `&&` 连接，导致工作区内存在指向外部的符号链接时 `candidate.startsWith(root + path.sep)` 为 `true` 从而放行逃逸读写。
2. **`peer-bridge.ts` 只读模式宿主机文件泄露风险**：本地 CLI 的 `read_only` / `plan` 模式仍允许读取宿主机绝对路径（如 `~/.ssh/*`、`owner.key`），未做 OS 级沙箱拦截。
3. **`genie_upsert` 健康状态枚举写错**：`EngineHealthStatus` 在 `@coveworker/shared` 中就绪值为 `'ok'`，但 PR #4 写成了 `'ready'`，导致引擎选择逻辑失效。
4. **`DELETE /api/engines/:id` 破坏历史数据并硬编码回退**：会硬删 `task_runs` 与 `usage_events`，且把角色无条件回退到 `'claude'`（本机未装 Claude 时会失效）。
5. **`DeliveryProfileView.tsx` 保存覆盖清空高阶字段**：每次切换三档模式都会将 `githubRepo`、`previewUrl`、`healthcheckUrl` 置为 `''`。

### 1.4 当前本地工作区未提交状态（Phase 0 需先收口）
本地 `main`（基于 `03e57c3`）当前有 7 个未提交文件：
- **后端（4 个）**：`packages/daemon/src/adapters/claude.ts`（抽出 `buildClaudeRunArgs` 与 `--allowedTools`）、`packages/daemon/src/adapters/gemini.ts`（`agy` OAuth 超时诊断）、`packages/daemon/src/config.ts`（Proxy 缓存失效重置）、`packages/daemon/tests/daemon.test.ts`（对应单测）。
- **前端（3 个）**：`packages/web/src/components/ChatWorkspace.tsx`、`packages/web/src/components/DecisionModal.tsx`、`packages/web/src/store/useCoveStore.ts`（非对话页不抢弹拍板弹窗、`decision:resolved` 自动关窗）。

---

## 二、核心设计原则与完整需求清单

以下 11 条为本次 V2 规划的全部硬性约束与产品需求：

1. **轻量 CLI 编排壳定位（零自研 Agent Harness）**
   - 所有模型推理与工具执行必须交给原生 CLI（`claude`、`codex`、`gemini`/`agy` 等）；
   - 允许通过“一键粘贴 API Key”自动探测协议与模型，但落库为**对应原生 CLI 的隔离分身**（`CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `GEMINI_API_KEY`），绝不在 Daemon 内自写 tool-use 循环。
2. **禁止手动逐轮切模型，保留被动限流自动换班**
   - 不在聊天框增加逐轮 `engineOverride` 切换；同一任务的阶段分工继续通过 `@不同 Genie` + Worktree + Context Capsule 完成，保住各 CLI 的 Prompt Cache；
   - 仅当当前 CLI（含 PMO）撞到 `rate_limited` / 额度耗尽时，同轮内按 `fallbackChain` 自动切到下一个健康 CLI 续跑，并**仅在该被动换班轮次**注入 ≤3,000 字符精简交接单。
3. **场景 B：跨机借用好友 / 远端机器的原生 CLI 改我本地 Worktree**
   - 因为坚持“不自研 Agent Harness”，原生 CLI 的内置文件/Bash 工具必然在 CLI 所在机器 B 的 `cwd` 上执行，代码必须物理同步至 B；
   - 通过 **Git Smart HTTP over WSS** 同步隔离分支（绝不传 `.env` 等私密文件），并允许 B 在沙箱内安装公开依赖（如 `npm ci`）快跑本地类型/单测，避免盲写；
   - 必须完整支持：**实时工作流与 trace 流式查看**、**多轮原生 `--resume` 连续对话**、**与 A 本地 PMO / 其他 Genie 双向通信**、**在 A 本地环境（吃满 `.env` 和 `node_modules`）执行最终 `local_verify` 校验**，以及**在 A 本机执行 Computer Use（`tabbit_*` / `desktop_*`）验收且绝不抢占 B 的鼠标键盘**。
4. **24×7 常驻 PMO 服务器 + 任意终端远程操控**
   - 支持在自备 24×7 服务器 / Mac mini 上运行常驻 Daemon（`coveworker serve`）；
   - 既能作为**云端常驻工作站**（平替 `orca serve`，笔记本/公司电脑/手机随时遥控，支持飞书/Telegram 深链接卡片），也能在接入笔记本本地项目时作为**永不休眠的远端 CLI 节点**（支持笔记本离线合盖后日志与 Patch 落盘暂存，上线自动追平）。
5. **零 Tailscale / 零 SSH / 零入站端口，开源无私服依赖**
   - 机器间通信全部由客户端与 Daemon **出站 WebSocket（`wss://`）**连向极简无状态中继（`packages/relay`）；
   - **开源代码默认 `relayUrl = ""`**（绝不内置或泄露作者私人中继到 GitHub）；设置页提供 **「不会配？让本机 Agent 帮我部署中继」** 一键 Prompt 按钮（支持 Docker / `npx` / Cloudflare Workers 自部署）；
   - 主理人配好中继后，生成的配对链接与二维码自动内嵌该中继地址，队友与手机全程无感、免填服务器地址。
6. **去中心化身份、双通道加密与分级安全模型**
   - **零注册身份名片**：本地 `~/.coveworker/identity.json` 自动生成 Ed25519 公私钥对，默认取 `git config user.name` 作为可修改昵称；中继不存用户账号表；
   - **安全通信双通道拆分**：
     - **手机 PWA / Web ↔ 自建中继 ↔ 24×7 Daemon**：采用 **TLS + 短期 `deviceToken`**（中继由团队自己部署，彻底避免浏览器密钥存储与 iOS Safari 7 天清理 IndexedDB 导致的频繁掉登录死结）；
     - **Daemon ↔ Daemon（Phase 3b 跨机代码同步与远程执行）**：采用 **端到端加密（E2EE）**（两端均为可安全落盘私钥的 Daemon）；
   - **防口令泄露与盗刷**：配对链接/二维码为 **5 分钟有效、单次作废** 的一次性票据；首次接入必须由宿主机**弹窗/飞书人工审批（可改备注名）**；审批后签发每台设备独立的长期凭证（`deviceToken`）；
   - **好友借用 4 道硬护栏**：默认自动到期（如 24h/7d）、每日运行次数与 Token 上限、单并发锁、实时可见胶囊 + 随时单设备毫秒级吊销或一键总闸熔断；
   - **信任域分级隔离（不把高成本一刀切）**：
     - *信任域内（自有 24×7 服务器 + 团队同事 · Phase 3a）*：威胁是手滑误读隔壁项目，采用项目级目录约束（或按需操作系统用户隔离）即可，不被复杂对抗性沙箱阻塞；
     - *信任域外（借用好友/陌生机器 CLI · Phase 3b）*：威胁是恶意读取宿主机敏感文件（`~/.ssh`、`~/.aws`、Keychain、SQLite 库），强制启用完整 OS 沙箱（macOS `sandbox-exec` / Linux `bwrap` / 容器），具体白名单策略由 **Phase 0 Keychain Spike** 实证后定案。
7. **多人共享项目治理、项目级权限隔离与无感迁移**
   - **项目级权限绑定 `(project_id, peer_pubkey) -> role`**：角色按具体项目独立授予（`owner` / `contributor` / `observer`）。同一个人在项目 A 可以是 `owner`，在项目 B 可以是 `contributor`，而在未获授权的项目 C 完全不可见（所有 REST/WS/MCP 请求按 `project_id` 强校验）。**该表与统一鉴权接口在 Phase 2 一步到位建好，避免 Phase 3a/3b 返工。**
   - **绝不因加入项目而“为所欲为”（4 道硬隔离）**：① 协作者写操作仅限于自己独立创建的 Worktree 分支，合入 `main`、高危 DB 变更、修改项目原则、增删共享 Genie 仅限该项目 `owner` 拍板；② 彼此任务分支互为只读旁观；③ **同机跨项目防越权**：同一台 24×7 服务器托管多个项目时，严格限制协作者 CLI 的工作目录范围与 MCP `projectId` 作用域，阻断跨项目访问 `.env` 或源码；④ 受单人/单项目配额并发控制，支持协作者 BYO CLI 分摊算力，Git 提交自动带 `Co-authored-by` 归属。
   - **PMO 主频道双模式一键切换**：① *默认小团队模式*：协作者可在 PMO 频道发言（由 Daemon 强制打上已认证昵称标签、按队列串行处理），关键拍板只认 `owner`；② *严格模式*：协作者对 PMO 主频道只读旁观。
   - **Owner 审批制 + 可选 GitHub 仓库权限联动**：任何协作者申请加入必须由项目 `owner` 明确「通过 / 设为只读 / 拒绝」；若项目关联 GitHub 仓库，零 OAuth 后端直接复用 `https://github.com/<username>.keys` 验签 + 宿主机 `gh api` 查询仓库真实权限，为审批卡片自动推荐对应角色并支持离职/移出仓库时联动收回权限（纯本地/非 GitHub 仓库自动跳过）。
   - **宿主机与 Owner 丝滑切换交接（独立后置为 Phase 4 / V2.1）**：项目状态（原则、看板、DAG、Context Capsule、PMO 会话、项目 Genie、成员与角色表）不含宿主机密钥，支持打包 `project-bundle.json` + Git 分支一键迁移至新服务器或移交新 Owner，并通过 Owner 签名的 `project:host_migrated` 防重放广播让全体队友无感切连新主机。
8. **无感极简 UX（隐藏分布式复杂度）**
   - 对用户不暴露“模式 A/B”、“SSH”、“Relay 协议”等术语，只保留 3 个核心心智：**「项目在哪里」**（侧边栏按 `本机` / `24×7 服务器` / `共享项目` 分组）、**「哪个 Genie 干」**、**「一个万能 `+ 联机` 框」**（自动识别主机/好友/项目链接）；
   - **隐式自动路由**：选本机项目 + 远端 Genie 自动走场景 B（同步本地 Worktree + 回传 Patch）；选 24×7 项目自动走场景 A（远端就地执行）；
   - **Genie 人格与算力解耦**：工牌右下角极简算力角标（本地无角标 / `☁️ 24×7` / `🤝 好友`），支持分享「纯算力」或「调教好的 Genie」，好友离线时柔和弹窗二选一（临时切本机 CLI / 等上线续跑）；
   - **宿主机零打扰旁观**：被借用时仅显示安静胶囊 `🤝 某某正在使用你的 Claude · [👁 旁观] [⏹ 停止]`。
9. **Token 成本控制与 Agent 灵活性/效率兼顾**
   - 保持原生 CLI Prompt Cache 与并发工具能力，中继与路由本身 **~0% 额外 Token 开销**；
   - **进展驱动熔断（不绑手脚）**：人在场主动开发时零多余审批、全速放行；仅在无人值守 24×7 挂机或好友借用时启用防死循环熔断，以 **`git write-tree` tree hash + 测试失败用例数** 作为进展指纹（两者均无变化才算无进展，天然免疫时间戳与行号抖动），再叠加连续 N 轮无人类确认的硬上限兜底，拒绝无脑定时轮询空转。
10. **UI 审美与品牌套件策略**
    - 保留深蓝玻璃拟态为默认主题，增加可选 Apple 黑白灰极简主题；交付配置三档化且保留折叠高级选项；品牌图标待结合现有 `CS` 字母标定稿后统一生成。
11. **未来商业化扩展边界（Open-Core）**
    - 严禁转售个人 Claude/Codex 消费者订阅；未来若在海外机器提供合规商业算力或托管 24×7 服务，必须基于官方 API / Bedrock / Vertex + 一次性隔离容器/MicroVM（Docker + gVisor / Firecracker）实现多租户强隔离。

---

## 三、系统技术架构方案

### 3.1 总体拓扑与数据流

```mermaid
flowchart LR
    subgraph DeviceA["主理人 / 调用方 A（本机 Laptop 或 24x7 主控端）"]
        WT_A["本地 Worktree + Git Smart HTTP + .env/node_modules"]
        PMO_A["PmoOrchestrator + local_verify / Tabbit / Desktop MCP"]
        WorkerProxy["RelayWorkerNode（含持久化租约锁）"]
    end

    subgraph Relay["开源极简无状态中继（packages/relay）"]
        WSS["WSS 内存房间路由（TLS / Daemon 间 E2EE 透传）"]
    end

    subgraph DeviceB["远端算力 / 好友电脑 B（Phase 3b 信任域外）"]
        PeerDaemon["Daemon 远端代理 + 127.0.0.1 MCP Loopback"]
        Sandbox["OS 隔离沙箱（sandbox-exec / bwrap / 容器）"]
        WT_B["临时隔离 Git Worktree + 公开依赖缓存"]
        CLI_B["原生 CLI（claude / codex / gemini）"]
        ObserverUI["宿主机只读旁观胶囊 + 急停按钮"]
    end

    subgraph MobileOrWeb["任意终端（手机 PWA / 公司电脑）"]
        ClientUI["Web / 桌面控制面（TLS + deviceToken）"]
    end

    WorkerProxy <-->|"出站 WSS（E2EE：Git Smart HTTP / 事件流）"| WSS
    WSS <-->|"出站 WSS（E2EE 加密帧）"| PeerDaemon
    ClientUI <-->|"出站 WSS（TLS：/api 与 /ws 桥接）"| WSS
    PMO_A -->|"调度"| WorkerProxy
    WT_A <-->|"git clone / fetch & push 临时分支"| WorkerProxy
    PeerDaemon --> Sandbox --> CLI_B
    CLI_B <--> WT_B
    CLI_B -->|"MCP 调用（PMO / local_verify / tabbit）"| PeerDaemon
    PeerDaemon -.->|"只读流 + 中止"| ObserverUI
```

### 3.2 与 Orca 技术栈的对比与借鉴
- **Orca 的定位**：主要面向单人连接自己的远程开发机/VPS，依赖 **OpenSSH / Tailscale SSH + `orca serve` + Tailscale 组网 + 远端 `.orca-remote` helper**。
- **我们的差异化**：不用 Tailscale/SSH，用 **出站 WSS Relay** 穿透内网，原生覆盖 **场景 B（好友 CLI 改本地 Worktree）**、**双向只读观察**、**本地 PMO 跨机互通** 与 **本地 Computer Use 验收**。
- **从 Orca 借鉴的 3 个关键工程模式**：
  1. **CLI 进程与网络传输解耦 + `seq` 断点续传**：B 侧事件流写本地缓冲并带递增 `seq`，网络闪断或电脑休眠重连后按 `seq` 补发，绝不中断正在运行的原生 CLI。
  2. **任务日志与中间产物落盘**：大体积输出和 diff 不长期驻留内存或塞爆协调者上下文。
  3. **严格坚持原生 CLI + Git Worktree 隔离**。

### 3.3 核心模块设计

#### 1. `packages/relay`（极简无状态 WSS 中继）
- **实现规模**：约 150–250 行 Node/TypeScript（基于 `ws` + 原生 `http`），同时提供 `Dockerfile`、`npx @coveworker/relay` 启动脚本与 Cloudflare Workers（Durable Object）可选模板。
- **核心职责**：
  - 维护内存态 `roomId -> { hostSocket, clientSockets }` 映射；零数据库、零业务数据落盘；
  - 可选环境变量 `RELAY_SECRET` 做建房/注册鉴权，防止外部陌生人蹭带宽；
  - 支持双通道：面向手机/Web 控制面走 **TLS 传输**；面向 Daemon ↔ Daemon 代码同步走 **应用层 E2EE**（`AES-256-GCM` 载荷加密，中继仅可见 `roomId`、目标路由头与密文帧）。
- **资源与成本估算（10–50 人团队并发）**：
  - CPU 极低，内存 < 50MB，磁盘 0；单台 1C1G / 5–10Mbps 轻量云主机即可胜任；
  - 首次 `git clone --depth=1 --single-branch`（通过 Git packfile 压缩）通常 1–5MB，后续 `git fetch` / `git push` 为几 KB–几十 KB，Token 额外开销 **~0%**。

#### 2. `RelayTransport`（双驱动传输层）、统一项目级鉴权与持久化租约锁（Phase 2 提前落库）
- **双驱动 `Transport` 抽象（中继模式 + 自有节点直连模式）**：
  - 上层应用鉴权（`project_members`、`deviceToken`、`RunTokens`）、`worktree_leases` 持久化租约锁、Git Smart HTTP 与前端 UI **完全解耦于底层传输**；
  - **WSS 中继模式（默认）**：面向借好友 CLI、手机 PWA 与跨内网零配置，5 分钟链接/二维码自动携带中继地址；
  - **直连模式（可选）**：面向自有 24×7 服务器、局域网或已配 Tailscale / 公网域名的节点，直接连接 `wss://<direct-host>`——**零中继单点、满带宽、零额外运维**；同一台 24×7 服务器可同时开放直连与中继双通道。
  - **远期演进（Phase 4+）**：中继承担信令通道，连上后可选升级 LAN 直连或 ICE/P2P 打洞，失败则无感回退中继转发，避免在 Phase 2/3 引入 NAT 穿透复杂度。
- **`identity.ts`**：首次启联机自动在 `~/.coveworker/identity.json`（权限 `0600`）生成 Ed25519 公私钥对；读取 `git config user.name`（兜底系统用户名）作为默认昵称。
- **SQLite 新增表（Phase 2 一步到位建齐，避免 Phase 3a/3b 返工）**：
  - `pairing_tickets(id, kind, project_id, scope_json, secret_hash, expires_at, used_at, created_at)`：5 分钟 TTL、单次消费。
  - `trusted_devices(id, peer_pubkey, display_name, is_owner_device, token_hash, relay_scopes_json, expires_at, daily_run_limit, daily_token_limit, active, last_seen_at, created_at)`：绑定个人/设备长期凭证与防盗刷配额。
  - `project_members(project_id, peer_pubkey, role, github_username, github_verified, github_permission, added_by_pubkey, created_at, revoked_at)`：项目级权限表（`role` 为 `owner` / `contributor` / `observer`），所有 `/api/projects/:id/*`、`/ws`、`/mcp` 从 Phase 2 起统一走 `authorize(device, projectId, requiredRole)`。
  - `worktree_leases(worktree_id, holder_run_id, holder_peer_id, fencing_token, expires_at, updated_at)`：**持久化租约锁（替代纯内存 `WorktreeWriteLock`）**，60s TTL + 15s 心跳续租 + 单调递增 `fencing_token`；彻底解决远端掉线死锁、24×7 服务器重启锁蒸发以及旧持有者醒来误写的问题。
  - `peer_usage_logs(id, device_id, project_id, session_id, is_run, tokens, created_at)`：24h 配额统计与防并发锁校验。
- **接入审批与 GitHub 权限联动流**：
  1. 客户端提交配对票 + Ed25519 自签名的 `{ pubkey, nickname, githubUsername?, sshSig? }`；
  2. 若该项目关联了 GitHub 仓库，宿主机自动拉取 `https://github.com/<username>.keys` 验签确认其 GitHub 身份，并调用本机 `gh api repos/<owner>/<repo>/collaborators/<username>/permission` 映射推荐角色（`admin`/`maintain` → 推荐联合 Owner、`write` → 推荐 Contributor、`read`/非成员 → 仅只读或高风险提醒；非 GitHub 项目自动跳过）；
  3. Host 弹出 Owner 审批卡片/弹窗（支持「通过 / 改备注名 / 降为只读 / 拒绝」）；批准后落库 `trusted_devices` + `project_members`，签发独立 `deviceToken` 并支持随时单人单设备毫秒级吊销或一键总闸重置（可选开启“GitHub 仓库移除协作者后自动暂停权限”复核）。

#### 3. `RelayWorkerNode` 与 Git Smart HTTP over WSS 同步（Phase 3b）
- 直接实现现有 `WorkerNode` 接口（`packages/daemon/src/workers/types.ts`）并注册进 `WorkerRegistry`，对 `PmoOrchestrator` 透明；**同时删除 `types.ts:64` 中未实现的 `RemoteWorkerHandshake` / `/ws/worker` 废弃占位**，避免协议分叉。
- **Git 原生同步 + 租约锁闭环（取代自研浅快照/`git apply`）**：
  1. 任务启动前在 A 本地申请 `worktree_leases` 持久化租约并拿到 `fencing_token`；若有未提交本地修改，自动在隔离 Worktree 分支打一个临时 WIP commit（绝不触碰 `main`）；
  2. A 通过已有的 WSS `/api` 隧道暴露受限的 **Git Smart HTTP 端点**（仅限该任务分支与单次 `RunToken`）；
  3. B 侧执行 `git clone --depth=1 --single-branch`（首次）或 `git fetch`（后续轮次）到隔离目录 `~/.coveworker/peer-wt/<sessionId>`——幂等性、大二进制文件、权限位、符号链接与 submodule 全部由 Git 原生 packfile 与 tree object 保证；
  4. **解决 B 侧“盲写”问题**：`.env` 与私有密钥绝不离开 A，但允许 B 在沙箱内执行公开源 `npm ci` / `pnpm install`（按 lockfile 哈希做本地只读依赖缓存复用），让 B 侧原生 CLI 在内循环就能秒级跑 `tsc` 与纯单测自修；
  5. B 侧启动原生 CLI，将 `onTextDelta` / `onTraceStep` / `onPlanUpdate` / `usage` 带 `seq` 实时回流 A；
  6. **关键回流时机**：每轮结束时、以及每次 CLI 调用 `local_verify` / `tabbit_*` / `desktop_*` / `worktree_diff` **之前**，B 自动把改动提交为临时 commit 并 `git push` 回 A 的对应任务分支（携带 `fencing_token` 校验是否仍持有有效租约）；会话结束自动清理 B 侧临时目录。

#### 4. 信任域分级沙箱与 MCP-over-WSS 反向代理
- **信任域分级隔离（`packages/daemon/src/relay/sandbox.ts`）**：
  - *信任域内（Phase 3a 自有 24×7 服务器 + 团队同事）*：采用工作目录白名单与项目级路径约束（及按需专用系统用户）防止误访问同机其他项目；不绑死在 `sandbox-exec` 兼容性上。
  - *信任域外（Phase 3b 借用好友/陌生机器 CLI）*：强制启用完整 OS 沙箱（macOS `sandbox-exec` / Linux `bwrap` / 容器），默认拒绝读取宿主机家目录敏感路径，仅放行临时 Worktree、公开包缓存与 CLI 最小必要目录。**若 Phase 0 Spike 证实苹果 Keychain 与某家 CLI OAuth 存在无法收口的冲突，则明确限制 Phase 3b 仅允许好友通过独立 API Key 分身或容器接入，绝不降低宿主机安全底线。**
- **MCP-over-WSS 反向代理**：
  - B 侧启动原生 CLI 时注入指向 B 本地回环代理端口的 `--mcp-config`；
  - CLI 调用 MCP 工具时，B 代理将 JSON-RPC 请求封装后经同一 E2EE WSS 通道发回 A 本地 `/mcp`（附带本次运行的 `RunToken`）；
  - **严格工具白名单**：默认放行 `board_read`、`context_read`、`context_publish`、`plan_update`、`ask_question`、`pmo_report`、`subagent_send`；按连接配置放行 `local_verify`（先触发 B `git push` 同步最新代码，再在 A 本地吃满 `.env` 与完整环境跑集成/构建校验）与 `tabbit_*` / `desktop_*`；**默认禁止** `worktree_merge`、`delivery_trigger` 等主干写操作。

#### 5. API 自动配置为原生 CLI 分身（`packages/daemon/src/adapters/api-to-cli.ts`）
- 用户粘贴 API Key（及可选自定义 Base URL）→ 轻量探活 `/v1/models` 或最小探测并拉取模型列表 → 自动映射为标准 CLI 引擎条目：
  - Anthropic 协议 → `type: 'claude'`（独立 `CLAUDE_CONFIG_DIR` + `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`）
  - OpenAI 兼容协议 → `type: 'codex'`（独立 `CODEX_HOME` + 生成 `config.toml` custom provider + `OPENAI_API_KEY`）
  - Gemini API 协议 → `type: 'gemini'`（注入 `GEMINI_API_KEY` + 可选 `GOOGLE_GEMINI_BASE_URL`）
- 密钥以 `0600` 权限保存（或与隔离 profile 存放），REST/WS 返回前端时永远脱敏为 `COVE_API_KEY_SET` + `COVE_API_KEY_HINT`。

#### 6. 项目宿主机 & Owner 无感迁移交接协议（`packages/daemon/src/relay/project-migration.ts`）
- **状态可迁移拆分**：`project-bundle.json` 仅打包项目原则、Goals & DAG、Context Capsule、PMO 会话与消息历史、项目定制 Genie、`project_members`（含公钥与角色），**严禁包含任何宿主机私钥、CLI OAuth 凭证或 API Key**。
- **一键迁主机 / 移交 Owner 流程**：
  1. 旧主机将活跃分支推送至 Git 远端（或打包增量 bundle），导出 `project-bundle.json` 传输至目标新主机；
  2. 新主机拉起仓库并导入项目元数据与 PMO 记忆，在 Relay 注册新的主机路由地址；
  3. 旧主机经 Relay 向所有在线/离线成员广播一条 **由原 Owner Ed25519 私钥签名的控制帧 `project:host_migrated`（含 `projectId`、`newHostPubkey`、`newRelayUrl`、`newOwnerPubkey?`、`seq`）**；
  4. 协作者客户端验签通过后自动切换后端连接与本地路由表，**侧边栏项目位置、看板与历史会话原地延续，无需重新扫码加群**；
  5. 支持可选定时将加密（或脱敏）元数据快照备份至独立分支/镜像，以应对原宿主机彻底宕机的灾备恢复。

---

## 四、分阶段详细开发计划与分工（V2.2 解耦路线）

> 路线拆解原则：**不把“24×7 遥控”“团队共享项目”“跨机借好友 CLI”死绑在一起**，按风险与依赖拆为独立可交付阶段，每个阶段结束即可真实使用。

### 开发协同与审核分工
- **架构把关 / 前端 UI/UX 审美 / 安全边界审核**：由当前主力模型（我）亲自把关实现与 Review（含主题切换、三档交付、侧边栏目录树、工牌角标、手机 PWA 交互、只读旁观胶囊、沙箱与鉴权审计）。
- **Codex CLI 协同开发（纯后端 / 协议 / 同步工具 / 单测）**：调用本机 `codex`（使用 `~/.cc-switch` 中的 Codex API）编写协议层、中继服务、Git Smart HTTP 传输封装与自动化测试套件。
  - *前置环境小修*：当前 npm 全局 `codex`（`/Users/charles/.nvm/versions/node/v24.19.0/bin/codex`）提示缺少 `@openai/codex-darwin-arm64` 可选依赖，Phase 0 启动前需先检查重装或配置可用 `codex` 二进制路径。

---

### Phase 0：工作区收口 + 清理遗留占位 + 沙箱 Keychain 技术 Spike（约 0.5–1 天）
- **任务**：
  1. 校验并提交保护当前工作区 7 个未提交改动（`claude.ts`、`gemini.ts`、`config.ts`、`daemon.test.ts`、`ChatWorkspace.tsx`、`DecisionModal.tsx`、`useCoveStore.ts`）；
  2. 删除 `packages/daemon/src/workers/types.ts:64` 未实现的 `RemoteWorkerHandshake` 废弃占位，统一采用 WSS Relay 路线；
  3. 修复/确认本机 Codex CLI 可运行状态；
  4. **【关键风险前置 Spike】**：半天实测 macOS `sandbox-exec` 包裹 `claude`、`codex`、`agy`/`gemini` 三家原生 CLI——重点验证在封锁 `~/.ssh`、`~/.aws`、`coveworker.db` 与其他项目目录的前提下，**macOS Keychain OAuth 凭据读取能否最小化放行并跑通一次真实文件编辑**。直接产出一页《Phase 3b 沙箱可行性结论》（若 OAuth Keychain 无法隔离，则提前定案 Phase 3b 好友借用仅限 API Key 隔离分身或容器隔离，绝不阻塞 Phase 1/2/3a）。
- **验收**：`npm run typecheck && npm run build && npm test` 全绿；输出明确的沙箱 Spike 实测报告。

### Phase 1：单机底座升级 + PR #4 精选移植 + API 自动配 CLI（约 2–3 天）
- **后端任务（Codex 协同 + 我审核）**：
  1. 新增 `packages/daemon/src/mcp/scope.ts`（`RunTokens`）并在 `server.ts` `/mcp` 与 `pmo.ts` 接入作用域校验（确保 `readTools` 保留主干已有的 `genie_list`）；
  2. 在 `shared/src/events.ts`、`server.ts` 中落地 `roles:updated` 广播与 `DELETE /api/roles/:id`；
  3. 修复 `gemini.ts` 移除 `command(sed *)`；在 `delivery/engine.ts` 支持 `deployCommand === '@auto'`；
  4. 在 `pmo.ts` & `quota.ts` 实现**限流同轮自动 fallback 重试 + 仅被动切换轮次注入 ≤3,000 字交接单**；
  5. 新增 `packages/daemon/src/adapters/api-to-cli.ts` 及 `/api/engines/autoconnect-cli`、`DELETE /api/engines/:id`（不删历史 `task_runs`，动态选择可用回退引擎）。
- **前端任务（我亲自把关审美）**：
  1. `theme.css` + `AmbientBackground.tsx` + `useCoveStore.ts`：上线 `surfaceStyle: 'glass' | 'minimal'` 可选极简主题（默认保留玻璃拟态）；
  2. `DeliveryProfileView.tsx`：三档傻瓜式交付卡片 + 3 开关 + **默认折叠的「高级选项」（切换不清空已有字段）**；
  3. `Sidebar.tsx`：Finder/Codex 式工作区文件夹树 + 右键菜单 + 删除归档 PMO 班次；
  4. `EngineBrandIcon.tsx` + `public/brands/*` + `EngineQuotaView.tsx`：官方厂商 Logo、2 列 Bento 卡片、顶部「粘贴 API Key 自动配 CLI」折叠条；
  5. `RoleBadgeWall.tsx` + `GlassSelect.tsx` + `App.tsx`：Genie 工牌完整不截断 + 删除按钮 + `roles:updated` 同步 + 单行分组下拉 + WKWebView 重影修复。
- **验收**：`npm run typecheck && npm run build && npm test`（覆盖 `RunTokens`、`roles:updated`、`api-to-cli`、PMO 限流自动换班、`@auto` 构建校验）全部通过，前端手动走查两套主题与各视图。

### Phase 2：开源极简 WSS 中继 + 自有 24×7 远程 PMO & 手机 PWA（交付目标 ③ · 约 3 天）
- **中继与后端（Codex 协同 + 我严审安全）**：
  1. 新增 `packages/relay`（无状态 WSS 房间路由、`RELAY_SECRET` 支持、Docker/CLI/Cloudflare 模板）；
  2. 新增 `packages/daemon/src/relay/`：`identity.ts`（Ed25519 名片）、`pairing.ts`（5 分钟单次票据 + 审批）、`transport.ts`（`Transport` 双驱动抽象：支持 **WSS 中继模式** 与 **自有节点直连模式**，默认不绑死）、`bridge-client.ts`（出站长连接 + TLS `/api/*` 与 `/ws` 桥接 + `seq` 断线补发）；
  3. SQLite 一次性落库 `pairing_tickets`、`trusted_devices`、**`project_members`**（Phase 2 写入当前 Owner）与 **`worktree_leases`**（持久化租约锁 + `fencing_token`），并全量接入统一项目级鉴权接口 `authorize(device, projectId, requiredRole)`；
  4. 实现 24×7 无人值守**进展驱动熔断**（指纹为 **`git write-tree` tree hash + 测试失败用例数** + 连续 N 轮无人类确认上限）；
  5. 补全 `coveworker serve --relay` CLI 入口（输出配对二维码与链接）。
- **前端与 PWA（我亲自把关审美）**：
  1. 设置页增加中继配置（默认留空 `""`）+ **「不会配？让本机 Agent 帮我部署中继」** 一键 Prompt 按钮 + 「已连接设备管理 / 单设备踢出 / 一键总闸」面板；
  2. 侧边栏工作区树支持 `本机` 与 `我的 24×7 服务器 🟢` 无感切换；
  3. 手机端 PWA 响应式单栏视图（TLS + `deviceToken`，底部 3 Tab：`PMO 对话` / `待我拍板` / `看板与 Diff`）+ 飞书/Telegram 深链接跳转支持。
- **验收**：本地起 `packages/relay` + 无头 Daemon 模拟跨网，自动化测试覆盖票据过期/单次作废、未审批拦截、单设备即时踢出、`seq` 断网重连续传、`worktree_leases` 超时过期与过期 `fencing_token` 拒绝写入、`git write-tree` 进展熔断；390×844 手机视口交互验收通过。

### Phase 3a：团队共享 24×7 项目协作（交付目标 ② · 信任域内 · 约 2 天）
- **后端任务（Codex 协同 + 我审核）**：
  1. 复用 Phase 2 已落库的 `project_members` 与 `authorize()` 切面，开放多成员角色（`owner` / `contributor` / `observer`）与严格的项目隔离路由过滤；
  2. 实现 Owner 审批流与可选 **GitHub 仓库权限联动**（`github.com/<username>.keys` 验签 + 宿主机 `gh api` 查权限自动推荐角色 + 可选离职自动暂停）；
  3. 实现信任域内同机多项目目录边界约束、PMO 频道双模式（默认小团队排队带身份发言 / 严格只读）、协作者独立 Worktree 分支、BYO CLI 绑定与 Git Commit `Co-authored-by` 归属、配额限制。
- **前端与审美（我亲自把关）**：
  1. 共享项目加入审批卡片（展示 GitHub 权限徽章与推荐角色，支持一键通过/降级只读/拒绝）；
  2. 共享项目内彼此任务分支的只读旁观视图与「提交验收」入口，PMO 双模式切换开关。
- **验收**：多成员权限隔离集成测试（项目 A `owner` / 项目 B `contributor` / 项目 C 不可见、GitHub 权限映射与降级处理、PMO 排队判权、高危/合并仅 Owner 可批）。

### Phase 3b：跨机借用好友原生 CLI（交付目标 ① · 场景 B · 信任域外 · 约 3–4 天）
- **后端与安全沙箱（Codex 协同 + 我逐行审计安全）**：
  1. 新增 `packages/daemon/src/workers/relay-worker.ts`（实现 `WorkerNode` 接口，绑定 `worktree_leases` 租约与 `fencing_token`）与 Daemon ↔ Daemon **E2EE** 加密传输；
  2. 实现 **Git Smart HTTP over WSS**（WIP 临时提交 → B 侧 `git clone --depth=1 --single-branch` / `git fetch` → B 侧沙箱内公开源 `npm ci` 依赖缓存快跑本地 `tsc`/单测 → 改动 `git push` 回 A 任务分支）；
  3. 新增 `packages/daemon/src/relay/sandbox.ts`，按 Phase 0 Spike 结论落地强隔离（macOS `sandbox-exec` / Linux `bwrap` / 或 API 分身容器兜底）；
  4. 实现 MCP-over-WSS 反向代理与 `local_verify`（自动触发推回后再在 A 本机吃 `.env` 跑完整测试）、`tabbit_*` / `desktop_*` 验收（调用前同步推回最新代码）；
  5. 实现好友 4 道硬护栏（自动到期、日次数/Token 熔断、单并发锁、实时可见）。
- **前端无感交互（我亲自把关审美）**：
  1. 万能 **「+ 联机」** 弹窗（自动识别主机/好友/项目链接）与分享二选一（「借出算力」/「借出 Genie」）；
  2. 工牌算力角标（`☁️ 24×7` / `🤝 好友`）、外援离线柔和二选一兜底弹窗；
  3. 宿主机零打扰底部/顶栏胶囊（`🤝 某某正在使用你的 CLI · [👁 旁观] [⏹ 停止]`）与只读抽屉。
- **验收**：双 Daemon + Relay 端到端集成测试（Git Smart HTTP `clone`/`fetch`/`push` → B 侧公开依赖快跑 → MCP-over-WSS 调通 `local_verify` 与 `ask_question` → `fencing_token` 拦截断线重连旧写入 → 对抗性沙箱拦截越权读宿主机敏感路径测试 → 好友超配额/吊销即时熔断）。

### Phase 4 / V2.1（后置独立演进）
- **项目宿主机 & Owner 无感迁移交接**（`packages/daemon/src/relay/project-migration.ts`）：`project-bundle.json` 导出导入、防重放 `project:host_migrated` 广播与定期灾备快照。
- **传输层直连升级（LAN / ICE P2P）**：在不改动上层业务与鉴权协议的前提下，让中继退居信令与兜底，大流量同步优先尝试点对点直连升级。

---

## 五、评审结论归档与剩余待验证项（Implementation Watchlist）

经双轮独立评审后，原 10 条拷问清单的收敛结论如下：

| 原问题 | 评审结论 / 当前状态 |
|---|---|
| **Q1. 手机 PWA E2EE 密钥死结** | **✅ 已解决**：拆分通道——手机/Web ↔ 自建中继 ↔ Daemon 改用 **TLS + `deviceToken`**，E2EE 仅保留在 Daemon ↔ Daemon 链路。 |
| **Q2. `sandbox-exec` 与三家 CLI / Keychain 兼容性** | **✅ Phase 0 Spike 已完成**：详见 [phase0-sandbox-spike.md](file:///Users/charles/Desktop/coveworker/docs/phase0-sandbox-spike.md)。实测证实：**不可全局封 `SecurityServer`（会破坏 Codex TLS），应封锁 `~/Library/Keychains`**；Codex 与 API Key 模式 Claude 可在强沙箱下运行，而强依赖 Keychain OAuth 的 `agy` 仅限自有/可信节点（Phase 3b 需走 API 分身+本机代理注入或容器）。 |
| **Q3. 自研 Worktree 同步二进制/符号链接/权限位边界** | **✅ 已解决**：放弃自研快照/patch apply，改用 **Git Smart HTTP over WSS** 原生 `clone`/`fetch`/`push`，问题域直接消解。 |
| **Q7. 24×7 进展熔断指纹可靠性** | **✅ 已解决**：明确采用 **`git write-tree` tree hash + 测试失败用例数** + 连续 N 轮无人确认硬上限。 |
| **Q8. Phase 2 数据结构是否导致 Phase 3 返工** | **✅ 已解决**：Phase 2 提前落库 `project_members`、`authorize()` 鉴权切面与 `worktree_leases` 持久化租约锁，并拆分 Phase 3a / 3b。 |
| **Q4. MCP-over-WSS 长耗时调用超时与幂等** | **⏳ Phase 3b 实现验证**：为 `local_verify` 等长命令设计 `callId` 异步票据 + 心跳保活，防止网络闪断重复执行。 |
| **Q5. 多人 PMO 队列化与判权冲突** | **⏳ Phase 3a 实现验证**：在提示词/MCP 层面绑定当前消息发送者角色，确保 Contributor 请求与 Owner 原则冲突时自动触发决策卡片。 |
| **Q6. Codex `CODEX_HOME` 与中转 `config.toml` 隔离** | **⏳ Phase 1 实现验证**：实测独立 `CODEX_HOME` 在本机共存 `ChatGPT.app` 与 `~/.cc-switch` 时不互相污染配置或登录态。 |
| **Q9. `project:host_migrated` 防重放与防脑裂** | **⏳ Phase 4 独立设计**：为迁移签名引入单调递增 `epoch` 与 Relay 路由记录校验，避免旧主机回滚与双主脑裂。 |
| **Q10. GitHub `.keys` 验签与 SSO 降级体验** | **⏳ Phase 3a 实现验证**：支持无 SSH Key（仅 HTTPS PAT）或企业 SAML SSO 拦截 `gh api` 时优雅降级为 Owner 人工确认提示。 |
