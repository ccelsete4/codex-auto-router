#!/usr/bin/env node
// Codex UserPromptSubmit Hook：
// 1. 检测到子进程递归标记（CODEX_AUTO_ROUTER_DEPTH >= 1）时直接静默退出。
// 2. 支持快捷命令：/route off | /route on | /route refresh。
// 3. 实时读取 ~/.codex/models_cache.json 中的最新主力可用模型与官方定位，注入极简上下文供 Codex 自主选型。

import fs from 'node:fs';
import { loadModelCatalog } from '../server/catalog.mjs';
import { loadRouterConfig, saveRouterConfig } from '../server/config.mjs';

function writeHookContext(text) {
  const payload = text
    ? {
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: text,
        },
      }
    : {};
  fs.writeSync(1, JSON.stringify(payload));
}

// 1. 防递归
const depth = Number.parseInt(process.env.CODEX_AUTO_ROUTER_DEPTH || '0', 10);
if (Number.isFinite(depth) && depth >= 1) {
  writeHookContext('');
  process.exit(0);
}

let rawInput = '';
try {
  rawInput = fs.readFileSync(0, 'utf8');
} catch {
  rawInput = '';
}

let promptText = '';
if (rawInput.trim()) {
  try {
    const parsed = JSON.parse(rawInput.replace(/^\uFEFF/, ''));
    promptText = String(parsed.prompt || '').trim();
  } catch {
    promptText = '';
  }
}

const config = loadRouterConfig();
const lower = promptText.toLowerCase();

// 2. 快捷指令：/route off | /route on | /route auto | /route manual <model> [effort] | /route rules on|off | /route refresh
if (/^\/route\s+off\b/.test(lower)) {
  config.enabled = false;
  saveRouterConfig(config);
  writeHookContext(
    '[codex-auto-router] 自动模型路由已关闭（enabled=false）。请用一句话向用户确认已关闭，本轮无需路由派发。'
  );
  process.exit(0);
}

if (/^\/route\s+on\b/.test(lower)) {
  config.enabled = true;
  saveRouterConfig(config);
  writeHookContext(
    '[codex-auto-router] 自动模型路由已开启（enabled=true）。请用一句话向用户确认已重新开启。'
  );
  process.exit(0);
}

if (/^\/route\s+rules\s+off\b/.test(lower)) {
  config.model_rules_enabled = false;
  saveRouterConfig(config);
  writeHookContext(
    '[codex-auto-router] 分模型专属规则注入已关闭（model_rules_enabled=false），后续路由派发将原样透传任务。请用一句话向用户确认。'
  );
  process.exit(0);
}

if (/^\/route\s+rules\s+on\b/.test(lower)) {
  config.model_rules_enabled = true;
  saveRouterConfig(config);
  writeHookContext(
    '[codex-auto-router] 分模型专属规则注入已开启（model_rules_enabled=true），后续路由将按目标模型/档位自动附加专属规则。请用一句话向用户确认。'
  );
  process.exit(0);
}

if (/^\/route\s+auto\b/.test(lower)) {
  config.routing_mode = 'auto';
  saveRouterConfig(config);
  writeHookContext(
    '[codex-auto-router] 已切换为自动路由模式（routing_mode=auto），将由你按任务复杂度自主挑选最合适的模型与推理强度。请用一句话向用户确认。'
  );
  process.exit(0);
}

if (/^\/route\s+manual\b/.test(lower)) {
  const parts = promptText.split(/\s+/);
  const nextModel = parts[2] ? parts[2].trim() : '';
  const nextEffort = parts[3] ? parts[3].trim().toLowerCase() : '';
  config.routing_mode = 'manual';
  if (nextModel) config.manual_model = nextModel;
  if (nextEffort) config.manual_reasoning_effort = nextEffort;
  saveRouterConfig(config);
  writeHookContext(
    `[codex-auto-router] 已切换为手动选模型模式（routing_mode=manual），当前锁定模型: ${config.manual_model}(${config.manual_reasoning_effort})。后续调用 route_dispatch 将强制使用该模型与强度。请用一句话向用户确认。`
  );
  process.exit(0);
}

if (/^\/route\s+refresh\b/.test(lower)) {
  writeHookContext(
    '[codex-auto-router] 用户请求立即刷新可用模型列表：请调用 MCP 工具 `refresh_models`（force: true）刷新最新模型清单，并简洁汇报最新可用主力模型。'
  );
  process.exit(0);
}

// 3. 若已关闭则静默
if (!config.enabled) {
  writeHookContext('');
  process.exit(0);
}

// 4. 动态读取最新主力模型列表（零硬编码，随账号 models_cache.json 自动更新）
const catalog = loadModelCatalog(config.cache_max_age_hours);
const overrides = config.model_effort_overrides || {};

const rulesTag = config.model_rules_enabled ? 'rules=ON' : 'rules=OFF';

let summary = '';
if (config.routing_mode === 'manual') {
  summary =
    `[codex-auto-router=MANUAL,${rulesTag}] 用户当前已关闭自动路由并手动锁定模型: ${config.manual_model}(${config.manual_reasoning_effort})。` +
    '调用 `route_dispatch` 时将强制使用该模型与推理强度（无需再另选模型）。';
} else if (config.auto_select && catalog.active_models.length > 0) {
  const modelBriefs = catalog.active_models.slice(0, 6).map((m) => {
    const prefEffort = overrides[m.slug] ? `默认effort=${overrides[m.slug]}` : `默认=${m.default_reasoning_level}`;
    const shortDesc = m.description.length > 42 ? m.description.slice(0, 42) + '…' : m.description;
    return `${m.slug}(${prefEffort}${shortDesc ? `; ${shortDesc}` : ''})`;
  });
  const staleNote = catalog.cache_stale
    ? ` [缓存已超${config.cache_max_age_hours}h，如需最新模型可先调 refresh_models]`
    : '';
  summary =
    `[codex-auto-router=AUTO,${rulesTag}] 最新主力模型: ${modelBriefs.join(' | ')}。${staleNote}` +
    '由你根据任务自主决定：简单/已匹配则直接答；需换模型或推理强度时直接选最合适 model+reasoning_effort 调 `route_dispatch` 并简短标明理由。';
} else {
  const tierSummary = Object.entries(config.tiers)
    .map(([tier, spec]) => `${tier}=${spec.model}(${spec.reasoning_effort})`)
    .join(', ');
  summary =
    `[codex-auto-router=TIERS,${rulesTag}] 档位: ${tierSummary}。` +
    '由你结合任务复杂度自主决定直接回答，或调用 `route_dispatch` 派发执行。';
}

writeHookContext(summary);
process.exit(0);
