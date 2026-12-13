import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { getCodexHome } from './config.mjs';

let cachedWinProxyUrl = undefined;

/**
 * Windows 下若当前进程未设置 HTTP(S)_PROXY，自动探测系统 WinINET 代理（如 127.0.0.1:7897）
 */
export function detectWindowsSystemProxy() {
  if (process.platform !== 'win32') return null;
  if (cachedWinProxyUrl !== undefined) return cachedWinProxyUrl;

  try {
    const res = spawnSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'],
      { encoding: 'utf8', windowsHide: true, timeout: 3000 }
    );
    if (res.status !== 0 || !/0x1\b/i.test(res.stdout || '')) {
      cachedWinProxyUrl = null;
      return null;
    }

    const srv = spawnSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'],
      { encoding: 'utf8', windowsHide: true, timeout: 3000 }
    );
    const match = (srv.stdout || '').match(/ProxyServer\s+REG_SZ\s+(.+)/i);
    if (!match) {
      cachedWinProxyUrl = null;
      return null;
    }

    let raw = match[1].trim();
    if (raw.includes('=')) {
      const httpsPart = raw
        .split(';')
        .map((s) => s.trim())
        .find((s) => /^https=/i.test(s));
      const httpPart = raw
        .split(';')
        .map((s) => s.trim())
        .find((s) => /^http=/i.test(s));
      raw = (httpsPart || httpPart || raw).replace(/^[^=]+=/, '').trim();
    }
    if (!raw) {
      cachedWinProxyUrl = null;
      return null;
    }
    cachedWinProxyUrl = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    return cachedWinProxyUrl;
  } catch {
    cachedWinProxyUrl = null;
    return null;
  }
}

/**
 * 解析 ~/.codex/config.toml 中的默认模型、默认推理强度与原生 codex.exe 路径
 */
export function readCodexUserDefaults() {
  const configPath = path.join(getCodexHome(), 'config.toml');
  const result = {
    default_model: null,
    default_reasoning_effort: null,
    codex_cli_path: null,
  };
  if (!fs.existsSync(configPath)) return result;

  try {
    const content = fs.readFileSync(configPath, 'utf8');
    const firstSectionIdx = content.search(/^\s*\[/m);
    const topBlock = firstSectionIdx === -1 ? content : content.slice(0, firstSectionIdx);

    const modelMatch = topBlock.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    if (modelMatch) result.default_model = modelMatch[1].trim();

    const effortMatch = topBlock.match(/^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m);
    if (effortMatch) result.default_reasoning_effort = effortMatch[1].trim();

    const cliMatch = content.match(/CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/);
    if (cliMatch && fs.existsSync(cliMatch[1])) {
      result.codex_cli_path = cliMatch[1];
    }
  } catch {
    // 忽略解析异常，走默认值
  }
  return result;
}

/**
 * 定位本机可执行的 codex 命令（Windows 下优先使用原生 codex.exe）
 */
export function resolveCodexExecutable(catalog) {
  if (process.env.CODEX_CLI_PATH && fs.existsSync(process.env.CODEX_CLI_PATH)) {
    return { command: process.env.CODEX_CLI_PATH, useShell: false };
  }
  if (catalog?.codex_cli_path && fs.existsSync(catalog.codex_cli_path)) {
    return { command: catalog.codex_cli_path, useShell: false };
  }
  const defaults = readCodexUserDefaults();
  if (defaults.codex_cli_path && fs.existsSync(defaults.codex_cli_path)) {
    return { command: defaults.codex_cli_path, useShell: false };
  }
  if (process.platform === 'win32') {
    const npmCmd = path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'codex.cmd');
    if (fs.existsSync(npmCmd)) {
      return { command: npmCmd, useShell: true };
    }
    return { command: 'codex.cmd', useShell: true };
  }
  return { command: 'codex', useShell: false };
}

/**
 * 构建带系统代理与防递归标记的子进程环境变量
 */
export function buildChildEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  if (!env.HTTPS_PROXY && !env.https_proxy && !env.HTTP_PROXY && !env.http_proxy) {
    const sysProxy = detectWindowsSystemProxy();
    if (sysProxy) {
      env.HTTP_PROXY = sysProxy;
      env.HTTPS_PROXY = sysProxy;
    }
  }
  return env;
}

/**
 * 读取 ~/.codex/models_cache.json 中的真实可用模型目录（含官方定位描述、优先级与缓存时效）
 */
export function loadModelCatalog(maxAgeHours = 12) {
  const cachePath = path.join(getCodexHome(), 'models_cache.json');
  const defaults = readCodexUserDefaults();
  const models = [];
  let fetchedAt = null;
  let clientVersion = null;
  let cacheAgeHours = null;
  let cacheStale = true;

  if (fs.existsSync(cachePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      fetchedAt = raw.fetched_at || null;
      clientVersion = raw.client_version || null;
      if (fetchedAt) {
        const ts = Date.parse(fetchedAt);
        if (Number.isFinite(ts)) {
          cacheAgeHours = Math.round(((Date.now() - ts) / 3600000) * 100) / 100;
          cacheStale = cacheAgeHours > maxAgeHours;
        }
      }

      for (const m of raw.models || []) {
        if (!m || !m.slug) continue;
        const efforts = (m.supported_reasoning_levels || [])
          .map((item) => item?.effort)
          .filter(Boolean);
        const description = String(m.description || '').replace(/\s+/g, ' ').trim();
        const isLegacy = /\b(legacy|previous generation)\b/i.test(description);
        models.push({
          slug: m.slug,
          display_name: m.display_name || m.slug,
          visibility: m.visibility || 'list',
          priority: Number.isFinite(m.priority) ? m.priority : 999,
          description,
          is_legacy: isLegacy,
          default_reasoning_level: m.default_reasoning_level || 'medium',
          context_window: Number.isFinite(m.context_window) ? m.context_window : 272000,
          supported_efforts: efforts.length > 0 ? efforts : ['low', 'medium', 'high'],
        });
      }
      models.sort((a, b) => a.priority - b.priority);
    } catch {
      // 缓存损坏时允许退化
    }
  }

  // 精选出最新主力模型（visibility=list 且非 legacy/previous generation）+ 专门审查模型
  const activeModels = models.filter((m) => m.visibility === 'list' && !m.is_legacy);
  const reviewModel = models.find((m) => /review/i.test(m.slug));
  if (reviewModel && !activeModels.some((m) => m.slug === reviewModel.slug)) {
    activeModels.push(reviewModel);
  }

  return {
    cache_path: cachePath,
    fetched_at: fetchedAt,
    client_version: clientVersion,
    cache_age_hours: cacheAgeHours,
    cache_stale: cacheStale,
    default_model: defaults.default_model,
    default_reasoning_effort: defaults.default_reasoning_effort,
    codex_cli_path: defaults.codex_cli_path,
    active_models: activeModels.length > 0 ? activeModels : models.slice(0, 5),
    models,
  };
}

/**
 * 主动静默刷新 ~/.codex/models_cache.json（通过轻量 codex exec 触发服务端拉取最新模型列表）
 */
export async function refreshModelCatalog({ force = false, maxAgeHours = 12, timeoutMs = 25000 } = {}) {
  const before = loadModelCatalog(maxAgeHours);
  if (!force && !before.cache_stale && before.models.length > 0) {
    return {
      refreshed: false,
      reason: `模型缓存仍新鲜（距上次更新 ${before.cache_age_hours ?? 0} 小时，阈值 ${maxAgeHours} 小时），无需重复拉取。`,
      catalog: before,
    };
  }

  // 触发一次极轻量的只读请求，让 Codex 内核刷新 models_cache.json
  const { command, useShell } = resolveCodexExecutable(before);
  const probeModel =
    before.active_models.find((m) => /luna|mini|fast/i.test(m.slug))?.slug ||
    before.active_models[before.active_models.length - 1]?.slug ||
    before.default_model ||
    'gpt-6-luna';

  const args = [
    'exec',
    '--ignore-user-config',
    '--ephemeral',
    '--skip-git-repo-check',
    '-m',
    probeModel,
    '-c',
    'model_reasoning_effort="low"',
    '-c',
    'approval_policy="never"',
    '-s',
    'read-only',
    '-',
  ];

  const env = buildChildEnv({ CODEX_AUTO_ROUTER_DEPTH: '1' });

  const startedAt = Date.now();
  const runInfo = await new Promise((resolve) => {
    let stderr = '';
    let timedOut = false;
    const child = spawn(command, args, {
      env,
      shell: useShell,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, timedOut, stderr: `${stderr}\n${err.message}` });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, timedOut, stderr });
    });

    child.stdin.write('ok', 'utf8');
    child.stdin.end();
  });

  const after = loadModelCatalog(maxAgeHours);
  const updated = Boolean(after.fetched_at && after.fetched_at !== before.fetched_at);

  return {
    refreshed: updated || runInfo.exitCode === 0,
    cache_timestamp_changed: updated,
    duration_ms: Date.now() - startedAt,
    probe_exit_code: runInfo.exitCode,
    timed_out: runInfo.timedOut,
    previous_fetched_at: before.fetched_at,
    current_fetched_at: after.fetched_at,
    catalog: after,
  };
}

/**
 * 校验并解析最终要使用的模型与推理强度，结合个人偏好覆盖（model_effort_overrides）与自动降级
 */
export function resolveModelSelection({ requestedModel, requestedEffort, tier, config, catalog }) {
  const tiers = config.tiers || {};
  const overrides = config.model_effort_overrides || {};
  const resolvedTier = requestedModel ? 'auto' : tier && tiers[tier] ? tier : 'balanced';
  const tierSpec = tiers[resolvedTier] || tiers.balanced || { model: 'gpt-6.2-sol', reasoning_effort: 'medium' };

  let targetModel = (requestedModel || tierSpec.model || catalog.default_model || 'gpt-6.2-sol').trim();
  let fallbackUsed = false;
  let fallbackReason = null;

  const modelList = catalog.models || [];
  let matched = modelList.find((m) => m.slug === targetModel);

  if (modelList.length > 0 && !matched) {
    // 若目标模型已下线，从最新主力模型中自动回退
    const fallbackModel =
      catalog.active_models?.[0] ||
      modelList.find((m) => m.slug === catalog.default_model) ||
      modelList[0];
    fallbackUsed = true;
    fallbackReason = `模型 "${targetModel}" 不在当前账号最新可用列表中，已自动回退到 "${fallbackModel.slug}"`;
    targetModel = fallbackModel.slug;
    matched = fallbackModel;
  }

  // 推理强度解析优先级：显式参数 > 个人模型偏好 model_effort_overrides > tier 配置 > 模型默认
  let targetEffort = (
    requestedEffort ||
    overrides[targetModel] ||
    (requestedModel ? null : tierSpec.reasoning_effort) ||
    matched?.default_reasoning_level ||
    catalog.default_reasoning_effort ||
    'medium'
  ).trim();

  if (matched && Array.isArray(matched.supported_efforts) && matched.supported_efforts.length > 0) {
    if (!matched.supported_efforts.includes(targetEffort)) {
      const nextEffort = matched.supported_efforts.includes('medium')
        ? 'medium'
        : matched.supported_efforts[0];
      fallbackUsed = true;
      fallbackReason = fallbackReason
        ? `${fallbackReason}；推理强度 "${targetEffort}" 不支持，已调整为 "${nextEffort}"`
        : `模型 "${targetModel}" 不支持推理强度 "${targetEffort}"，已自动调整为 "${nextEffort}"`;
      targetEffort = nextEffort;
    }
  }

  return {
    tier: resolvedTier,
    model: targetModel,
    reasoning_effort: targetEffort,
    context_window: matched?.context_window || 272000,
    fallback_used: fallbackUsed,
    fallback_reason: fallbackReason,
  };
}
