#!/usr/bin/env node
// Codex Auto Router — 零外部依赖的本地 stdio MCP Server (v0.3.0)
// 支持：自动刷新模型目录、动态自主选型、--json 全量遥测采集、MCP App (SEP-1865) 深色监控面板。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { detectRuntimeCapabilities, loadModelCatalog, refreshModelCatalog } from './catalog.mjs';
import {
  getRouterConfigPath,
  loadRouterConfig,
  readRouteHistory,
  saveRouterConfig,
} from './config.mjs';
import { dispatchToModel, getActiveRunsSnapshot } from './dispatcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const SERVER_INFO = {
  name: 'codex-auto-router',
  version: '1.0.0',
};

/**
 * Windows 下通过用户级计划任务（Interactive Session 1）独立拉起顶部贴合 HUD，彻底脱离父进程 Job Object
 */
function ensureTopHudRunning() {
  if (process.platform !== 'win32') return;
  if (process.env.CODEX_AUTO_ROUTER_NO_HUD === '1') return;
  const config = loadRouterConfig();
  if (config.hud_enabled === false) return;

  const hudScript = path.join(PLUGIN_ROOT, 'hud', 'codex-hud.ps1');
  if (!fs.existsSync(hudScript)) return;

  try {
    const escapedPath = hudScript.replace(/"/g, '\\"');
    const tr = `powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "${escapedPath}"`;
    const psCmd = `schtasks /Create /F /TN CodexAutoRouterHUD /SC ONCE /ST 23:59 /TR '${tr.replace(/'/g, "''")}' | Out-Null; schtasks /Run /TN CodexAutoRouterHUD | Out-Null`;
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psCmd],
      {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: process.env,
      }
    );
    child.unref();
  } catch {
    // 拉起失败不影响 MCP 主服务
  }
}

ensureTopHudRunning();

const TOOLS = [
  {
    name: 'refresh_models',
    description:
      '主动检查并刷新本机 Codex 最新可用模型列表（models_cache.json），返回最新主力模型清单、官方定位描述与支持的推理强度，便于 Codex 刷新后直接自主选型。',
    inputSchema: {
      type: 'object',
      properties: {
        force: {
          type: 'boolean',
          description: '是否强制联网刷新（默认 false：仅在缓存过期或缺失时刷新）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_route_profiles',
    description:
      '查看当前自动路由模式与开关、实时运行中任务数、最新主力可用模型（含官方定位描述与上下文窗口）、个人推理强度偏好及快捷档位映射。',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: {
          type: 'boolean',
          description: '可选。设为 true 时若缓存已过期会自动先刷新模型列表。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'route_dispatch',
    description:
      '由 Codex 自主判断后，从最新可用模型中选择最合适的 model + reasoning_effort（或快捷 tier）派发执行，返回结果正文、真实 Token/速度/上下文占比遥测并实时同步到顶部常驻 HUD 状态栏。',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: '完整、自洽的任务说明与必要上下文（子进程无法看到主会话历史）。',
        },
        model: {
          type: 'string',
          description: '推荐。直接指定从最新模型列表中选出的目标模型 slug（如 gpt-6.3-astra / gpt-6.2-sol / gpt-6-luna / gpt-6.1-terra）。',
        },
        reasoning_effort: {
          type: 'string',
          description: '可选。指定推理强度（如 low / medium / high / xhigh）；省略时自动遵循 model_effort_overrides（如 gpt-6.3-astra 默认 medium）。',
        },
        tier: {
          type: 'string',
          enum: ['fast', 'balanced', 'deep', 'review'],
          description: '可选快捷档位（未显式传 model 时生效）：fast / balanced / deep / review。',
        },
        reason: {
          type: 'string',
          description: '简短说明选择该模型与推理强度的理由（写入审计日志并便于向用户展示）。',
        },
        cwd: {
          type: 'string',
          description: '可选。任务执行的工作目录绝对路径。',
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write'],
          description: '沙箱权限，默认 read-only；仅在确需改文件时传 workspace-write。',
        },
        timeout_sec: {
          type: 'number',
          description: '可选。超时秒数（10~900，默认 180）。',
        },
        backend: {
          type: 'string',
          enum: ['auto', 'codex-cli', 'api'],
          description: '可选。单次指定执行引擎：auto（默认自动检测）/ codex-cli（OAuth 订阅与沙箱）/ api（纯 HTTP API 直连，零 CLI 依赖）。',
        },
        apply_model_rules: {
          type: 'boolean',
          description: '可选。单次覆盖分模型规则开关（true=注入目标模型专属规则；false=原样透传任务不注入规则）。',
        },
        refresh_before_dispatch: {
          type: 'boolean',
          description: '可选。若为 true 且模型缓存已过期，派发前自动刷新一次模型列表。',
        },
      },
      required: ['task', 'reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'configure_router',
    description:
      '修改并实时持久化自动路由配置（无需重装插件）：开关 enabled、自动动态选型 auto_select、缓存刷新周期、model_effort_overrides 偏好及快捷 tiers。',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: '是否开启自动路由提示。' },
        auto_select: { type: 'boolean', description: '是否优先由 Codex 根据实时模型列表动态选型。' },
        routing_mode: {
          type: 'string',
          enum: ['auto', 'manual'],
          description: '路由模式：auto（Codex 自主按任务选模型）| manual（锁定使用 manual_model + manual_reasoning_effort）。',
        },
        manual_model: { type: 'string', description: '手动模式下锁定的目标模型 slug。' },
        manual_reasoning_effort: { type: 'string', description: '手动模式下锁定的推理强度（low / medium / high / xhigh 等）。' },
        hud_enabled: { type: 'boolean', description: '是否自动显示 Codex 顶部贴合常驻 HUD 状态栏。' },
        model_rules_enabled: { type: 'boolean', description: '是否开启分模型专属规则注入（关闭后原样透传任务，不附加模型规则）。' },
        backend: {
          type: 'string',
          enum: ['auto', 'codex-cli', 'api'],
          description: '默认执行引擎：auto（自动兼容订阅与 API）/ codex-cli / api。',
        },
        api: {
          type: 'object',
          description: 'HTTP API 直连配置（无 CLI 或使用 API Key / 第三方 Provider 时生效）。',
          properties: {
            base_url: { type: 'string', description: 'OpenAI 兼容 API Base URL（如 https://api.openai.com/v1 或 http://127.0.0.1:11434/v1）。' },
            api_key_env: { type: 'string', description: '存放 API Key 的环境变量名（默认 OPENAI_API_KEY）。' },
            wire_api: { type: 'string', enum: ['auto', 'responses', 'chat'], description: '接口协议：auto（自动回退）/ responses / chat。' },
          },
        },
        cache_max_age_hours: { type: 'number', description: '模型缓存过期小时数（0.5~168，默认 12）。' },
        default_sandbox: { type: 'string', enum: ['read-only', 'workspace-write'] },
        default_timeout_sec: { type: 'number', description: '默认派发超时秒数（15~900）。' },
        model_effort_overrides: {
          type: 'object',
          description: '为特定模型指定默认推理强度（如 {"gpt-6.3-astra": "medium"}；传 null 可清除某项）。',
          additionalProperties: { type: ['string', 'null'] },
        },
        model_rules: {
          type: 'object',
          description: '自定义分模型专属规则（by_model 精确匹配模型名优先，by_tier 档位兜底；某项传 null 可清除）。',
          properties: {
            by_model: {
              type: 'object',
              additionalProperties: { type: ['string', 'null'] },
            },
            by_tier: {
              type: 'object',
              additionalProperties: { type: ['string', 'null'] },
            },
          },
        },
        tiers: {
          type: 'object',
          description: '按档位名（fast / balanced / deep / review）更新 { model, reasoning_effort, description }。',
          additionalProperties: {
            type: 'object',
            properties: {
              model: { type: 'string' },
              reasoning_effort: { type: 'string' },
              description: { type: 'string' },
            },
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_route_stats',
    description: '查询实时运行中任务数、近期路由执行历史、吞吐速度（t/s）、上下文占比与各模型/档位命中统计。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '返回的最近记录条数（默认 20，最大 200）。' },
      },
      additionalProperties: false,
    },
  },
];

function wrapJsonToolResult(payload, { isError = false } = {}) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

async function handleToolCall(name, args = {}) {
  const running = getActiveRunsSnapshot();

  if (name === 'refresh_models') {
    const config = loadRouterConfig();
    const res = await refreshModelCatalog({
      force: Boolean(args.force),
      maxAgeHours: config.cache_max_age_hours,
    });
    const recent = readRouteHistory(5).reverse();
    return wrapJsonToolResult(
      {
        ...running,
        refreshed: res.refreshed,
        cache_timestamp_changed: res.cache_timestamp_changed ?? false,
        reason: res.reason || null,
        duration_ms: res.duration_ms ?? 0,
        fetched_at: res.catalog.fetched_at,
        cache_age_hours: res.catalog.cache_age_hours,
        session_default_model: res.catalog.default_model,
        session_default_reasoning_effort: res.catalog.default_reasoning_effort,
        model_effort_overrides: config.model_effort_overrides,
        active_models: res.catalog.active_models,
        total_models: res.catalog.models.length,
        recent,
      },
      { withUi: true }
    );
  }

  if (name === 'list_route_profiles') {
    const config = loadRouterConfig();
    let catalog = loadModelCatalog(config.cache_max_age_hours);
    let refreshedInfo = null;

    if (args.refresh && catalog.cache_stale) {
      const refreshRes = await refreshModelCatalog({
        force: false,
        maxAgeHours: config.cache_max_age_hours,
      });
      catalog = refreshRes.catalog;
      refreshedInfo = {
        refreshed: refreshRes.refreshed,
        cache_timestamp_changed: refreshRes.cache_timestamp_changed ?? false,
      };
    }

    const recent = readRouteHistory(5).reverse();
    const runtimeCaps = detectRuntimeCapabilities(config, catalog);

    return wrapJsonToolResult(
      {
        ...running,
        runtime_capabilities: runtimeCaps,
        config_path: getRouterConfigPath(),
        router_enabled: config.enabled,
        auto_select: config.auto_select,
        routing_mode: config.routing_mode,
        manual_model: config.manual_model,
        manual_reasoning_effort: config.manual_reasoning_effort,
        model_rules_enabled: config.model_rules_enabled,
        model_rules: config.model_rules,
        cache_max_age_hours: config.cache_max_age_hours,
        cache_fetched_at: catalog.fetched_at,
        cache_age_hours: catalog.cache_age_hours,
        cache_stale: catalog.cache_stale,
        refresh_result: refreshedInfo,
        default_sandbox: config.default_sandbox,
        default_timeout_sec: config.default_timeout_sec,
        session_default_model: catalog.default_model,
        session_default_reasoning_effort: catalog.default_reasoning_effort,
        model_effort_overrides: config.model_effort_overrides,
        tiers: config.tiers,
        active_models: catalog.active_models,
        all_available_models: catalog.models.map((m) => ({
          slug: m.slug,
          display_name: m.display_name,
          visibility: m.visibility,
          priority: m.priority,
          is_legacy: m.is_legacy,
          context_window: m.context_window,
          supported_efforts: m.supported_efforts,
        })),
        recent,
      },
      { withUi: true }
    );
  }

  if (name === 'route_dispatch') {
    const res = await dispatchToModel(args);
    return wrapJsonToolResult(res, { isError: !res.ok, withUi: true });
  }

  if (name === 'configure_router') {
    const current = loadRouterConfig();
    const next = {
      ...current,
      ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
      ...(typeof args.auto_select === 'boolean' ? { auto_select: args.auto_select } : {}),
      ...(args.routing_mode ? { routing_mode: args.routing_mode } : {}),
      ...(typeof args.manual_model === 'string' && args.manual_model.trim()
        ? { manual_model: args.manual_model.trim() }
        : {}),
      ...(typeof args.manual_reasoning_effort === 'string' && args.manual_reasoning_effort.trim()
        ? { manual_reasoning_effort: args.manual_reasoning_effort.trim() }
        : {}),
      ...(typeof args.hud_enabled === 'boolean' ? { hud_enabled: args.hud_enabled } : {}),
      ...(typeof args.model_rules_enabled === 'boolean' ? { model_rules_enabled: args.model_rules_enabled } : {}),
      ...(args.backend ? { backend: args.backend } : {}),
      ...(args.api && typeof args.api === 'object'
        ? { api: { ...(current.api || {}), ...args.api } }
        : {}),
      ...(args.model_rules && typeof args.model_rules === 'object'
        ? {
            model_rules: {
              by_model: {
                ...(current.model_rules?.by_model || {}),
                ...(args.model_rules.by_model || {}),
              },
              by_tier: {
                ...(current.model_rules?.by_tier || {}),
                ...(args.model_rules.by_tier || {}),
              },
            },
          }
        : {}),
      ...(Number.isFinite(args.cache_max_age_hours)
        ? { cache_max_age_hours: args.cache_max_age_hours }
        : {}),
      ...(args.default_sandbox ? { default_sandbox: args.default_sandbox } : {}),
      ...(Number.isFinite(args.default_timeout_sec)
        ? { default_timeout_sec: args.default_timeout_sec }
        : {}),
      model_effort_overrides: {
        ...current.model_effort_overrides,
        ...(args.model_effort_overrides && typeof args.model_effort_overrides === 'object'
          ? args.model_effort_overrides
          : {}),
      },
      tiers: {
        ...current.tiers,
      },
    };
    if (args.tiers && typeof args.tiers === 'object') {
      for (const [tierKey, patch] of Object.entries(args.tiers)) {
        if (!patch || typeof patch !== 'object') continue;
        next.tiers[tierKey] = {
          ...(next.tiers[tierKey] || {}),
          ...patch,
        };
      }
    }
    const saved = saveRouterConfig(next);
    return wrapJsonToolResult({
      saved: true,
      config_path: getRouterConfigPath(),
      config: saved,
    });
  }

  if (name === 'get_route_stats') {
    const limit = Number.isFinite(args.limit) ? Math.floor(args.limit) : 20;
    const records = readRouteHistory(limit);
    const byModel = {};
    const byTier = {};
    let okCount = 0;
    let totalDuration = 0;
    let totalTps = 0;
    let tpsCount = 0;

    for (const r of records) {
      if (r.ok) okCount += 1;
      if (Number.isFinite(r.duration_ms)) totalDuration += r.duration_ms;
      if (Number.isFinite(r.telemetry?.tokens_per_sec) && r.telemetry.tokens_per_sec > 0) {
        totalTps += r.telemetry.tokens_per_sec;
        tpsCount += 1;
      }
      const mKey = `${r.model} (${r.reasoning_effort})`;
      byModel[mKey] = (byModel[mKey] || 0) + 1;
      byTier[r.tier] = (byTier[r.tier] || 0) + 1;
    }

    return wrapJsonToolResult(
      {
        ...running,
        total_returned: records.length,
        success_count: okCount,
        avg_duration_ms: records.length > 0 ? Math.round(totalDuration / records.length) : 0,
        avg_tokens_per_sec: tpsCount > 0 ? Math.round((totalTps / tpsCount) * 10) / 10 : 0,
        by_tier: byTier,
        by_model: byModel,
        recent: records.slice(-10).reverse(),
      },
      { withUi: true }
    );
  }

  return {
    isError: true,
    content: [{ type: 'text', text: `未知工具: ${name}` }],
  };
}

// ===== JSON-RPC 2.0 Stdio 传输层（自动兼容 NDJSON 与 Content-Length 帧） =====

let transportMode = 'ndjson';
let rawBuffer = Buffer.alloc(0);

function sendMessage(msg) {
  const json = JSON.stringify(msg);
  if (transportMode === 'lsp') {
    const bytes = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2025-03-26';
      sendMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === 'ping') {
      sendMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'resources/list') {
      sendMessage({ jsonrpc: '2.0', id, result: { resources: [] } });
      return;
    }

    if (method === 'resources/templates/list') {
      sendMessage({ jsonrpc: '2.0', id, result: { resourceTemplates: [] } });
      return;
    }

    if (method === 'resources/read') {
      sendMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32002, message: `Resource not found: ${params?.uri}` },
      });
      return;
    }

    if (method === 'prompts/list') {
      sendMessage({ jsonrpc: '2.0', id, result: { prompts: [] } });
      return;
    }

    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      sendMessage({ jsonrpc: '2.0', id, result });
      return;
    }

    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

function drainBuffer() {
  while (rawBuffer.length > 0) {
    let start = 0;
    while (start < rawBuffer.length && (rawBuffer[start] === 0x0a || rawBuffer[start] === 0x0d)) {
      start += 1;
    }
    if (start > 0) rawBuffer = rawBuffer.subarray(start);
    if (rawBuffer.length === 0) break;

    const headPreview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString('ascii');
    if (/^Content-Length:/i.test(headPreview)) {
      transportMode = 'lsp';
      const sepIdx = rawBuffer.indexOf('\r\n\r\n');
      if (sepIdx === -1) break;
      const headerStr = rawBuffer.subarray(0, sepIdx).toString('ascii');
      const lenMatch = headerStr.match(/Content-Length:\s*(\d+)/i);
      if (!lenMatch) {
        rawBuffer = rawBuffer.subarray(sepIdx + 4);
        continue;
      }
      const contentLength = Number.parseInt(lenMatch[1], 10);
      const bodyStart = sepIdx + 4;
      if (rawBuffer.length < bodyStart + contentLength) break;

      const bodyStr = rawBuffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
      rawBuffer = rawBuffer.subarray(bodyStart + contentLength);
      try {
        handleJsonRpcMessage(JSON.parse(bodyStr));
      } catch (err) {
        process.stderr.write(`[codex-auto-router] JSON parse error: ${err.message}\n`);
      }
      continue;
    }

    const nlIdx = rawBuffer.indexOf(0x0a);
    if (nlIdx === -1) break;
    const line = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
    rawBuffer = rawBuffer.subarray(nlIdx + 1);
    if (!line) continue;
    try {
      handleJsonRpcMessage(JSON.parse(line));
    } catch (err) {
      process.stderr.write(`[codex-auto-router] NDJSON parse error: ${err.message}\n`);
    }
  }
}

process.stdin.on('data', (chunk) => {
  rawBuffer = Buffer.concat([rawBuffer, chunk]);
  drainBuffer();
});

process.stdin.on('end', () => {
  if (rawBuffer.length > 0 && transportMode === 'ndjson') {
    const tail = rawBuffer.toString('utf8').trim();
    if (tail) {
      try {
        handleJsonRpcMessage(JSON.parse(tail));
      } catch {
        // ignore trailing incomplete data
      }
    }
  }
});
