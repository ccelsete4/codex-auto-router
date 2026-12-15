---
name: auto-route
description: 实时感知并按需刷新本机 Codex 最新可用模型列表，由 Codex 根据任务复杂度与上下文自主选择最合适的 model + reasoning_effort 通过 route_dispatch 派发执行。
---

# Codex 自动模型路由（Auto Route · 动态刷新自主选型）

当插件 `codex-auto-router` 启用时，你负责根据**实时模型清单、任务复杂度与对话上下文**自主判断是否需要换模型/调推理强度。

## 1. 动态刷新与自主选型流程

1. **何时先刷新模型清单（`refresh_models`）**：
   - 当 Hook 提示模型缓存已过期，或用户提到“刷新模型 / 看看有哪些新模型 / 用最新模型”，先调用 `refresh_models`（必要时 `force: true`）拉取最新列表后再做选择。
   - 若缓存新鲜，直接参考 Hook 注入的实时主力模型列表即可（需要完整列表或支持的所有 `reasoning_effort` 时调 `list_route_profiles`）。
2. **何时直接回答（不调用 `route_dispatch`）**：
   - 简短寒暄、澄清问题、1～2 步即可完成的常规问答或小改动。
   - 当前会话已绑定的模型与推理强度已经最匹配该任务。
   - 用户明确说“直接用当前模型回答”或“不要路由”。
3. **何时自主选型并调用 `route_dispatch`**：
   - **优先直接指定 `model` + `reasoning_effort`**（而非死板套用旧档位），结合每个模型的官方定位动态挑选：
     - 轻量高吞吐任务（翻译、格式化、简单摘要、批处理）→ 选最新轻量快速模型（如 `gpt-6-luna` / `low`）。
     - 日常编码、单文件修改、常规问答 → 选最新主力高效编码模型（如 `gpt-6.2-sol` / `medium`）。
     - 视觉/界面理解或桌面交互分析 → 选擅长视觉的模型（如 `gpt-6.1-terra` / `medium`）。
     - 复杂架构设计、跨模块疑难排查、严密推导 → 选旗舰模型（如 `gpt-6.3-astra`，**遵循用户偏好默认用 `medium`**，仅在极难问题时才显式提高到 `high`/`xhigh`）。
     - 代码审查、Diff 风险与边界安全检查 → 选审查专用模型（如 `codex-auto-review` / `high`）。
   - 也可直接用快捷 `tier`（`fast` / `balanced` / `deep` / `review`）。

## 2. 派发与安全规范

- 调用 `route_dispatch` 时：
  - `task` 必须完整自洽（子进程 `--ephemeral` 独立执行，看不到主会话历史）。
  - `reason` 必填，用一句简短中文说明选型理由。
  - `sandbox` 默认 `read-only`；仅在任务确需修改或创建文件时，才传 `workspace-write` 并给准确 `cwd`。
- 顶部常驻 HUD 状态栏会自动展示当前任务模型、运行状态、`t/s`、耗时与上下文占比；对话正文中保持清爽，必要时仅在末尾用极简一句话说明路由理由即可，不要重复刷屏贴长监测块。

## 3. 配置实时生效（无需重装插件）

- 用户说“以后某模型默认用某 effort”“修改档位”“开关自动路由” → 调用 `configure_router`（即时写入 `~/.codex/auto-router/config.json`，下一轮立即生效）。
- 用户想查历史与命中统计 → 调用 `get_route_stats`。
- 用户想开启/关闭分模型专属规则（或自定义某模型的规则）→ 调用 `configure_router` 修改 `model_rules_enabled` / `model_rules`（即时生效）；单次派发也可通过 `route_dispatch` 的 `apply_model_rules` 参数临时覆盖。
- 用户想切换「Codex 自动选模型」还是「用户手动指定模型」→ 调用 `configure_router` 修改 `routing_mode`（`"auto"` | `"manual"`）、`manual_model` 与 `manual_reasoning_effort`；在 `"manual"` 模式下，无论如何传参都会强制走用户锁定的模型与强度。
- 快捷指令：`/route off`、`/route on`、`/route auto`、`/route manual <model> [effort]`、`/route refresh`、`/route rules on`、`/route rules off`。
