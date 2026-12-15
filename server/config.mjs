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
  routing_mode: 'auto', // 'auto'（Codex 自主按任务选模型）| 'manual'（用户手动锁定模型与推理强度）
  manual_model: 'gpt-6.2-sol',
  manual_reasoning_effort: 'medium',
  hud_enabled: true,
  // 分模型专属规则开关：开启后按目标模型/档位自动注入对应执行规则；关闭后原样透传任务
  model_rules_enabled: true,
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
  // 分模型专属规则（优先匹配 by_model[slug]，未命中时按 by_tier[tier] 兜底）
  model_rules: {
    by_model: {
      'gpt-6-luna':
        '轻量快速模式：直接输出最终结果，简洁准确、避免冗长铺垫，尽量保持用户指定格式。',
      'gpt-6.2-sol':
        '工程编码模式：优先给出最小正确改动，代码清晰可维护，简明列出关键变更点与验证方式。',
      'gpt-6.3-astra':
        '深度推理模式：先做系统性根因分析或架构权衡，给出可复核的依据、边界风险与清晰落地方案。',
      'gpt-6.1-terra':
        '视觉与交互模式：聚焦界面结构、布局细节、坐标/元素状态与可观察证据，描述精准无歧义。',
      'codex-auto-review':
        '代码审查模式：按严重程度（高/中/低）分级指出 Bug、安全与边界风险，并给出最小修复建议。',
    },
    by_tier: {
      fast: '轻量快速档位：直奔主题，快速、准确地给出精炼结果。',
      balanced: '均衡编码档位：注重工程实用性与可维护性，给出清晰的改动与验证步骤。',
      deep: '深度思考档位：先分析根因与权衡，再给出严谨完整的解决方案。',
      review: '专项审查档位：重点排查逻辑缺陷、边界条件与安全隐患，按优先级列出结论。',
    },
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
  if (raw.routing_mode === 'auto' || raw.routing_mode === 'manual') {
    base.routing_mode = raw.routing_mode;
  }
  if (typeof raw.manual_model === 'string' && raw.manual_model.trim()) {
    base.manual_model = raw.manual_model.trim();
  }
  if (typeof raw.manual_reasoning_effort === 'string' && raw.manual_reasoning_effort.trim()) {
    base.manual_reasoning_effort = raw.manual_reasoning_effort.trim();
  }
  if (typeof raw.hud_enabled === 'boolean') base.hud_enabled = raw.hud_enabled;
  if (typeof raw.model_rules_enabled === 'boolean') base.model_rules_enabled = raw.model_rules_enabled;
  if (raw.backend === 'auto' || raw.backend === 'codex-cli' || raw.backend === 'api') {
    base.backend = raw.backend;
  }
  if (raw.model_rules && typeof raw.model_rules === 'object') {
    if (raw.model_rules.by_model && typeof raw.model_rules.by_model === 'object') {
      for (const [slug, ruleText] of Object.entries(raw.model_rules.by_model)) {
        const k = slug.trim();
        if (!k) continue;
        if (ruleText === null) {
          delete base.model_rules.by_model[k];
        } else if (typeof ruleText === 'string' && ruleText.trim()) {
          base.model_rules.by_model[k] = ruleText.trim();
        }
      }
    }
    if (raw.model_rules.by_tier && typeof raw.model_rules.by_tier === 'object') {
      for (const [tierKey, ruleText] of Object.entries(raw.model_rules.by_tier)) {
        const k = tierKey.trim();
        if (!k) continue;
        if (ruleText === null) {
          delete base.model_rules.by_tier[k];
        } else if (typeof ruleText === 'string' && ruleText.trim()) {
          base.model_rules.by_tier[k] = ruleText.trim();
        }
      }
    }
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
