# Codex Auto Router (`codex-auto-router`)

一个适用于 **Codex Desktop App** 与 **Codex CLI** 的自动模型路由与顶部实时遥测监控插件。**无需安装全局 `codex` CLI**，同时兼容 **ChatGPT/Codex OAuth 订阅**、**OpenAI API Key** 及任意 **OpenAI-Compatible 第三方 Provider（OpenRouter / DeepSeek / Ollama / LM Studio 等）**，零 `npm` 外部依赖。

## 核心特性

- **全形态免 CLI 适配（OAuth 订阅 + API 双引擎）**
  - **引擎 A（Codex CLI / Desktop 内置二进制）**：自动发现环境变量、`config.toml`、**Codex Desktop App 内置 `codex` 二进制（Windows/macOS）**或全局 PATH，未装 npm 全局 CLI 也能直接复用 OAuth 订阅与完整工具沙箱。
  - **引擎 B（纯 HTTP API 直连，零 CLI 依赖）**：自动读取 `config.json`、`~/.codex/config.toml` 的 `[model_providers.<name>]` 或 `OPENAI_API_KEY` / `OPENAI_BASE_URL`，优先调用 `/v1/responses` 并在端点不支持时自动回退 `/v1/chat/completions`。
- **自主模型与推理强度路由（支持「自动 / 手动」一键切换）**
  - **自动模式（`routing_mode: "auto"`）**：实时读取 `~/.codex/models_cache.json` 中当前账号最新主力模型、官方定位与支持的所有 `reasoning_effort`，由 Codex 自主判断是否换模型并调用 `route_dispatch`（默认保留 `gpt-6.3-astra` 使用 `medium` 偏好，以及 `fast / balanced / deep / review` 快捷档位）。
  - **手动模式（`routing_mode: "manual"`）**：可通过顶部 HUD 悬停面板的「自动路由」拨动开关随时关闭自动路由，直接在面板内点击模型胶囊与推理强度按钮手动锁定模型（也支持 `/route manual <model> [effort]`）。
- **安全隔离与自动代理适配**
  - 底层调用 `codex exec --ignore-user-config --ephemeral --json`，完整复用 OAuth 订阅且不污染历史会话。
  - 通过 `CODEX_AUTO_ROUTER_DEPTH` 彻底防递归，Windows 下自动探测系统代理（WinINET）。
- **Codex 顶部固定常驻 HUD 状态栏（Windows）**
  - 自动锁定贴合于 Codex Desktop 顶部标题栏右侧（`WS_EX_NOACTIVATE`，不抢焦点、不占任务栏、不可误拖动）。
  - 实时展示：`● 运行中数`｜`当前模型 · 推理强度`｜`吞吐速率 (t/s)`｜`耗时 (s)`｜`上下文窗口环形占比 (%)`。
  - **逐对话实时联动**：通过 Windows UI Automation 自动识别当前切换的 Codex 对话，并实时同步该对话自己的模型与上下文构成。
  - **悬停展开上下文详情**：多段彩色堆叠进度条 + 5 项上下文构成拆解（模型回复、工具调用与结果、用户消息、系统提示与规则、思考推理）+ 缓存命中率 + 近期自动路由切换记录。

## 安装方式

### 方式 1：通过 Codex CLI 从 GitHub 直接安装（推荐）

```powershell
codex plugin marketplace add ccelsete4/codex-auto-router
codex plugin add codex-auto-router@codex-auto-router
```

### 方式 2：克隆到本地通用安装（无 `codex` CLI 也能一键装）

```bash
git clone https://github.com/ccelsete4/codex-auto-router.git
cd codex-auto-router
# 跨平台一键安装（自动识别 Desktop 内置二进制；完全无 CLI 时自动直装配置）
node ./scripts/install.mjs
```

Windows 也可直接运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-local.ps1
```

卸载：

```bash
node ./scripts/install.mjs --uninstall
```

## API Key / 第三方 Provider 配置（可选）

使用 ChatGPT/Codex OAuth 订阅时**零配置开箱即用**；如需走 API Key 或第三方兼容端点，只需在对话中让 Codex 调用 `configure_router`，或编辑 `~/.codex/auto-router/config.json`：

```json
{
  "backend": "api",
  "api": {
    "base_url": "https://api.openai.com/v1",
    "api_key_env": "OPENAI_API_KEY",
    "wire_api": "auto"
  }
}
```

## 日常使用

- 正常发消息即可，Codex 会按需自主决定直接回答或路由派发。
- 对话快捷指令：`/route auto`（开启 Codex 自动选模型）、`/route manual <model> [effort]`（手动锁定模型与强度）、`/route off`（关闭提示）、`/route on`（开启提示）、`/route refresh`（立即刷新最新模型列表）、`/route rules on|off`（开关分模型专属规则注入）。
- **分模型专属规则（可自由开关）**：默认按目标模型（`by_model` 精确匹配优先）与档位（`by_tier` 兜底）注入不同执行规范（如 `gpt-6-luna` 极简直出、`gpt-6.2-sol` 最小正确改动、`gpt-6.3-astra` 深度根因与权衡、`codex-auto-review` 分级风险审查）；可通过 `/route rules off`、顶部 HUD 右键菜单或 `configure_router` 随时关闭（关闭后完全原样透传任务）。
- 自然语言调参：直接让 Codex 调用 `configure_router` 修改偏好（持久化在 `~/.codex/auto-router/config.json`，即时生效，无需重装）。

## 本地自测

```powershell
# Hook、MCP 协议与防递归自测
node .\scripts\smoke-test.mjs

# 含一次真实轻量路由派发测试
node .\scripts\smoke-test.mjs --live
```

## License

MIT
