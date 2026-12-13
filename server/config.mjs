import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function getRouterDataDir() {
  return path.join(getCodexHome(), 'auto-router');
}

export function getRouterConfigPath() {
  return path.join(getRouterDataDir(), 'config.json');
}

export function getRouterHistoryPath() {
  return path.join(getRouterDataDir(), 'history.jsonl');
}

export function getLiveStatusPath() {
  return path.join(getRouterDataDir(), 'live-status.json');
}

export function readLiveStatus() {
  const statusPath = getLiveStatusPath();
  if (!fs.existsSync(statusPath)) {
    return {
      updated_at: null,
      running_count: 0,
      running_tasks: [],
      last_completed: null,
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    return {
      updated_at: raw.updated_at || null,
      running_count: Array.isArray(raw.running_tasks) ? raw.running_tasks.length : 0,
      running_tasks: Array.isArray(raw.running_tasks) ? raw.running_tasks : [],
      last_completed: raw.last_completed || null,
    };
  } catch {
    return {
      updated_at: null,
      running_count: 0,
      running_tasks: [],
      last_completed: null,
    };
  }
}

export function writeLiveStatus(updater) {
  try {
    const current = readLiveStatus();
    const next = typeof updater === 'function' ? updater(current) : updater;
    const normalized = {
      updated_at: new Date().toISOString(),
      running_count: Array.isArray(next.running_tasks) ? next.running_tasks.length : 0,
      running_tasks: Array.isArray(next.running_tasks) ? next.running_tasks : [],
      last_completed: next.last_completed ?? current.last_completed ?? null,
    };
    const dir = getRouterDataDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(getLiveStatusPath(), JSON.stringify(normalized, null, 2) + '\n', 'utf8');
    return normalized;
  } catch {
    return null;
  }
}

export function getLiveStatePath() {
  return path.join(getRouterDataDir(), 'live-state.json');
}

export function writeLiveState(state) {
  try {
    const dir = getRouterDataDir();
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${getLiveStatePath()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, getLiveStatePath());
  } catch {
    // 状态文件写入失败不影响主流程
  }
}

export const DEFAULT_ROUTER_CONFIG = {
  enabled: true,
  auto_select: true,
  hud_enabled: true,
  // 执行引擎：auto（自动：优先 Codex CLI/Desktop 二进制，无二进制或显式配置 API 时自动直连 HTTP API）| codex-cli | api
  backend: 'auto',
  cache_max_age_hours: 12,
  default_sandbox: 'read-only',
  default_timeout_sec: 180,
  // HTTP API 直连配置（适用于无 CLI 或 API Key / 第三方 OpenAI-Compatible 端点）
  api: {
    base_url: '',
    api_key_env: 'OPENAI_API_KEY',
    wire_api: 'auto', // auto（先尝试 /responses，不支持则回退 /chat/completions）| responses | chat
  },
  // 针对特定模型的默认推理强度偏好（当动态选型未显式指定 effort 时生效）
  model_effort_overrides: {
    'gpt-6.3-astra': 'medium',
  },
  // 兼容快捷档位映射（也可由 Codex 直接从实时模型目录自主挑选）
  tiers: {
    fast: {
      model: 'gpt-6-luna',
      reasoning_effort: 'low',
      description: '简单翻译、格式转换、快速摘要与轻量批处理',
    },
    balanced: {
      model: 'gpt-6.2-sol',
      reasoning_effort: 'medium',
      description: '日常编码、单文件修改与常规问答',
    },
    deep: {
      model: 'gpt-6.3-astra',
      reasoning_effort: 'medium',
      description: '复杂架构设计、跨模块疑难排查与深度推理',
    },
    review: {
      model: 'codex-auto-review',
      reasoning_effort: 'high',
      description: '代码审查、Git Diff 风险与安全边界检查',
    },
  },
};

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function mergeRouterConfig(raw) {
  const base = deepClone(DEFAULT_ROUTER_CONFIG);
  if (!raw || typeof raw !== 'object') return base;

  if (typeof raw.enabled === 'boolean') base.enabled = raw.enabled;
  if (typeof raw.auto_select === 'boolean') base.auto_select = raw.auto_select;
  if (typeof raw.hud_enabled === 'boolean') base.hud_enabled = raw.hud_enabled;
  if (raw.backend === 'auto' || raw.backend === 'codex-cli' || raw.backend === 'api') {
    base.backend = raw.backend;
  }
  if (raw.api && typeof raw.api === 'object') {
    if (typeof raw.api.base_url === 'string') base.api.base_url = raw.api.base_url.trim();
    if (typeof raw.api.api_key_env === 'string' && raw.api.api_key_env.trim()) {
      base.api.api_key_env = raw.api.api_key_env.trim();
    }
    if (raw.api.wire_api === 'auto' || raw.api.wire_api === 'responses' || raw.api.wire_api === 'chat') {
      base.api.wire_api = raw.api.wire_api;
    }
  }
  if (Number.isFinite(raw.cache_max_age_hours) && raw.cache_max_age_hours >= 0.5 && raw.cache_max_age_hours <= 168) {
    base.cache_max_age_hours = Number(raw.cache_max_age_hours);
  }
  if (raw.default_sandbox === 'read-only' || raw.default_sandbox === 'workspace-write') {
    base.default_sandbox = raw.default_sandbox;
  }
  if (Number.isFinite(raw.default_timeout_sec) && raw.default_timeout_sec >= 15 && raw.default_timeout_sec <= 900) {
    base.default_timeout_sec = Math.floor(raw.default_timeout_sec);
  }

  if (raw.model_effort_overrides && typeof raw.model_effort_overrides === 'object') {
    for (const [slug, effort] of Object.entries(raw.model_effort_overrides)) {
      if (typeof effort === 'string' && effort.trim()) {
        base.model_effort_overrides[slug.trim()] = effort.trim();
      } else if (effort === null) {
        delete base.model_effort_overrides[slug.trim()];
      }
    }
  }

  if (raw.tiers && typeof raw.tiers === 'object') {
    for (const [tierName, spec] of Object.entries(raw.tiers)) {
      if (!spec || typeof spec !== 'object') continue;
      const existing = base.tiers[tierName] || {
        model: 'gpt-6.2-sol',
        reasoning_effort: 'medium',
        description: '',
      };
      base.tiers[tierName] = {
        model: typeof spec.model === 'string' && spec.model.trim() ? spec.model.trim() : existing.model,
        reasoning_effort:
          typeof spec.reasoning_effort === 'string' && spec.reasoning_effort.trim()
            ? spec.reasoning_effort.trim()
            : existing.reasoning_effort,
        description: typeof spec.description === 'string' ? spec.description : existing.description,
      };
    }
  }
  return base;
}

export function loadRouterConfig() {
  const cfgPath = getRouterConfigPath();
  if (!fs.existsSync(cfgPath)) {
    return deepClone(DEFAULT_ROUTER_CONFIG);
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return mergeRouterConfig(raw);
  } catch {
    return deepClone(DEFAULT_ROUTER_CONFIG);
  }
}

export function saveRouterConfig(config) {
  const merged = mergeRouterConfig(config);
  const dir = getRouterDataDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(getRouterConfigPath(), JSON.stringify(merged, null, 2) + '\n', 'utf8');
  return merged;
}

export function appendRouteHistory(entry) {
  try {
    const dir = getRouterDataDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(getRouterHistoryPath(), JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // 审计日志失败不影响主流程
  }
}

export function readRouteHistory(limit = 30) {
  const histPath = getRouterHistoryPath();
  if (!fs.existsSync(histPath)) return [];
  try {
    const lines = fs
      .readFileSync(histPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    const slice = lines.slice(-Math.max(1, Math.min(limit, 200)));
    return slice
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}
