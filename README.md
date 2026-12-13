# Codex Auto Router (`codex-auto-router`)

一个适用于 **Codex Desktop App** 与 **Codex CLI** 的自动模型路由与顶部实时遥测监控插件，直接复用本机 **ChatGPT / Codex OAuth 订阅**（无需额外 API Key，零 `npm` 外部依赖）。

## 核心特性

- **自主模型与推理强度路由（零硬编码）**
  - 实时读取 `~/.codex/models_cache.json` 中当前账号最新主力模型、官方定位与支持的所有 `reasoning_effort`，并提供 `refresh_models` 工具按需自动刷新。
  - 由 Codex 结合当前任务复杂度与上下文自主判断：简单问题直接回答；需要换模型/推理强度时自动调用 `route_dispatch`（默认保留 `gpt-6.3-astra` 使用 `medium` 偏好，以及 `fast / balanced / deep / review` 快捷档位）。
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

### 方式 2：克隆到本地安装

```powershell
git clone https://github.com/ccelsete4/codex-auto-router.git
cd codex-auto-router
powershell -ExecutionPolicy Bypass -File .\scripts\install-local.ps1
```

卸载：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-local.ps1
```

## 日常使用

- 正常发消息即可，Codex 会按需自主决定直接回答或路由派发。
- 对话快捷指令：`/route off`（关闭）、`/route on`（开启）、`/route refresh`（立即刷新最新模型列表）。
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
