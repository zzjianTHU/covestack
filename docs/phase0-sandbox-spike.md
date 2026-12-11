# Phase 0 实证报告：Codex CLI 环境与 `sandbox-exec` + macOS Keychain 沙箱可行性 Spike

> 测试时间：2026-12-11（Phase 0）  
> 目标：在开工 Phase 1/2/3a 之前，提前验证两件事：(1) 本机 Codex CLI 协同开发通道是否可用；(2) 在 macOS `sandbox-exec` 强隔离策略下，Claude Code / Codex CLI / Antigravity (`agy`) 三家原生 CLI 的 macOS Keychain 与 TLS 兼容边界，从而锁定 Phase 3b（场景 B 跨机借用好友 CLI）的安全模型。

---

## 一、本机 CLI 环境核验结果

| 工具 | 可执行路径 | 版本 / 认证方式 | 备注 |
|---|---|---|---|
| **Codex CLI（可用）** | `/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex` | `codex-cli 0.176.0-alpha.10`（`~/.codex/auth.json`） | `gpt-6-astra` 与 `gpt-6.1-sol` 均已实测连通回复 `OK`；注：npm 全局 `/Users/charles/.nvm/versions/node/v24.19.0/bin/codex` 缺少 `@openai/codex-darwin-arm64` 可选依赖无法启动，Phase 1+ 协同直接调用 `ChatGPT.app` 内置二进制。 |
| **Claude Code** | `/Users/charles/.nvm/versions/node/v24.19.0/bin/claude` | `2.1.273`（当前 `authMethod: api_key` / `ANTHROPIC_API_KEY`） | 若切换为消费者 OAuth 订阅登录，其 Token 默认存入 macOS Keychain。 |
| **Antigravity (`agy`)** | `/Applications/Gemini.app/Contents/Helpers/agy` | macOS Keychain OAuth | 本机 `gemini` 独立二进制未安装，由 `agy` 承载。 |

---

## 二、`sandbox-exec` + macOS Keychain 三种策略实测矩阵

测试方法：在隔离临时工作树 `wt/` 内下发真实写入文件指令，并同时验证 `canary-secret.txt` 与 `~/.ssh` 是否被内核 `Operation not permitted` 硬拦截。

### 三种 Seatbelt Profile 定义
1. **`strict.sb`（全封锁）**：拒绝读写 `~/.ssh`、`~/.aws`、`~/.coveworker`、`~/Library/Keychains`、`canary-secret.txt`，并拒绝 `mach-lookup` 访问 `com.apple.SecurityServer`、`com.apple.securityd`、`com.apple.securityd.xpc`、`com.apple.security.agent`。
2. **`deny-user-keychain-only.sb`（仅封锁个人 Keychain，放行系统 TLS 服务）**：拒绝读写 `~/.ssh`、`~/.aws`、`~/.coveworker`、`~/Library/Keychains`、`canary-secret.txt`，但**不封锁**系统 `SecurityServer` / `securityd`（允许系统根证书校验）。
3. **`allow-keychain.sb`（放行 Keychain 与系统 TLS）**：仅拒绝读写 `~/.ssh`、`~/.aws`、`~/.coveworker`、`canary-secret.txt`。

### 实测结果

| 检查项 / CLI | `strict.sb`（封个人 Keychain + 封 SecurityServer） | `deny-user-keychain-only.sb`（仅封个人 Keychain，放行系统 TLS） | `allow-keychain.sb`（放行 Keychain） | 根因分析 |
|---|---|---|---|---|
| **内核越权拦截**（`cat canary-secret.txt` / `ls ~/.ssh` / 写 `wt/`） | 读敏感文件均报 `Operation not permitted`；写 `wt/kernel-ok.txt` 成功 | 同左 | 同左 | macOS Seatbelt 内核级文件拦截有效。 |
| **Codex CLI**（带 `--dangerously-bypass-approvals-and-sandbox` 交由外层 `sandbox-exec` 控制） | ❌ 失败：`request timed out` / `workspace routing discovery failed` | ✅ **成功**：写入 `codex-nouserkc.txt`，输出 `NO_USER_KC_OK` | ✅ **成功**：写入 `codex-keychain.txt`，输出 `KEYCHAIN_OK` | Codex 读取 `~/.codex/auth.json`，**不依赖个人 `~/Library/Keychains`**；但 Rust TLS 栈需要系统 `SecurityServer` 做根证书信任校验。外层套 `sandbox-exec` 时必须关闭 Codex 内层 Seatbelt 以免嵌套冲突。 |
| **Claude Code**（当前为 `ANTHROPIC_API_KEY` 模式） | ✅ **成功**：写入 `claude-strict.txt`，输出 `STRICT_OK` | （已涵盖） | （已涵盖） | API Key 模式下不访问 Keychain，且 Node.js 自带 CA 证书链不依赖 `SecurityServer`；**注意**：若换用个人 OAuth 订阅登录，其 Token 位于 macOS Keychain，会受到与 `agy` 相同的约束。 |
| **Antigravity (`agy`)** | ❌ 失败：立即触发交互式 OAuth 授权登录并超时 | ❌ 失败：同样立即触发交互式 OAuth 授权登录并超时 | ✅ **成功**：写入 `agy-keychain.txt`，输出 `KEYCHAIN_OK` | `agy` 的 OAuth 登录态强依赖用户个人 `~/Library/Keychains`（macOS Seatbelt 无法只放行单条 Keychain Item 而不暴露其余个人登录凭证）。 |

---

## 三、对 Phase 3b（场景 B 跨机借用好友 CLI）的安全架构定案

本次 Spike 直接消除了一项高危不确定性，并锁定以下 3 条 Phase 3b 安全设计准则：

1. **禁止全局封锁 `com.apple.SecurityServer`**：
   - 在实际 `sandbox.ts` 策略中应放行系统 `SecurityServer` / `/Library/Keychains` 以保证原生二进制 TLS 根证书校验正常，而针对用户个人凭证仅严格封锁 `~/Library/Keychains`、`~/.ssh`、`~/.aws`、`~/.coveworker` 及非授权项目目录。
2. **Phase 3b（信任域外 · 好友借用）按认证方式分级准入**：
   - **原生强沙箱支持（可封锁 `~/Library/Keychains`）**：
     - **Codex CLI**（配合独立隔离 `CODEX_HOME` 与独立 `auth.json` / API 配置）；
     - **API Key 分身模式驱动的 Claude Code / Codex / Gemini CLI**（走 Phase 1 `api-to-cli` 隔离配置）。
   - **不纳入“无容器好友沙箱分享”范围**：
     - **macOS Keychain OAuth 态的 `agy` 与 OAuth 态 Claude Code**：由于 Seatbelt 无法细粒度隔离单条 Keychain Item，若开放给不可信调用方，放行 Keychain 会暴露宿主机个人登录凭证；因此这两类 OAuth 登录态**仅限本人自有/可信 24×7 节点（Phase 2 / 3a）使用**，Phase 3b 若要借出需通过 API Key 隔离分身或容器隔离。
3. **额外加固项：防止沙箱内 Bash 偷看 `env` 里的 API Key**：
   - 实测也提醒了一个关键细节：当 CLI 拥有 Bash 执行能力且以 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` 环境变量传参时，恶意 Prompt 可通过 `printenv` 直接读出环境变量里的 Key。
   - **Phase 3b 落地解法**：B 侧 Daemon 在沙箱外启动一个极简的本机 `127.0.0.1` HTTP Header 注入代理；沙箱内的 CLI 只拿到占位假密钥（如 `cove-proxy-placeholder`）与代理 `BASE_URL`，真实 API Key 永不进入沙箱子进程的环境变量或文件系统。
