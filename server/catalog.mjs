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
 * 解析 ~/.codex/config.toml 中的默认模型、默认推理强度、原生 codex.exe 路径与自定义 model_provider 配置
 */
export function readCodexUserDefaults() {
  const configPath = path.join(getCodexHome(), 'config.toml');
  const result = {
    default_model: null,
    default_reasoning_effort: null,
    codex_cli_path: null,
    model_provider: null,
    provider_base_url: null,
    provider_env_key: null,
    provider_wire_api: null,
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

    const providerMatch = topBlock.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m);
    if (providerMatch) result.model_provider = providerMatch[1].trim();

    const cliMatch = content.match(/CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/);
    if (cliMatch && fs.existsSync(cliMatch[1])) {
      result.codex_cli_path = cliMatch[1];
    }

    // 若配置了自定义 model_provider，提取 [model_providers.<name>] 的 base_url / env_key / wire_api
    if (result.model_provider) {
      const escaped = result.model_provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const secRe = new RegExp(`^\\s*\\[model_providers\\.(?:"${escaped}"|'${escaped}'|${escaped})\\]\\s*$`, 'm');
      const secMatch = content.match(secRe);
      if (secMatch && secMatch.index !== undefined) {
        const afterSec = content.slice(secMatch.index + secMatch[0].length);
        const nextSecIdx = afterSec.search(/^\s*\[/m);
        const secBlock = nextSecIdx === -1 ? afterSec : afterSec.slice(0, nextSecIdx);

        const baseUrlM = secBlock.match(/^\s*base_url\s*=\s*["']([^"']+)["']/m);
        if (baseUrlM) result.provider_base_url = baseUrlM[1].trim();

        const envKeyM = secBlock.match(/^\s*env_key\s*=\s*["']([^"']+)["']/m);
        if (envKeyM) result.provider_env_key = envKeyM[1].trim();

        const wireM = secBlock.match(/^\s*wire_api\s*=\s*["']([^"']+)["']/m);
        if (wireM) result.provider_wire_api = wireM[1].trim();
      }
    }
  } catch {
    // 忽略解析异常，走默认值
  }
  return result;
}

/**
 * 自动扫描 Codex Desktop App 内置的 codex 二进制（无需用户单独安装全局 npm codex CLI）
 */
function findCodexDesktopBinary() {
  const candidates = [];
  const home = os.homedir();
  const codexHome = getCodexHome();

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    // 1. %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe
    const binRoot = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    if (fs.existsSync(binRoot)) {
      try {
        for (const entry of fs.readdirSync(binRoot, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            const p = path.join(binRoot, entry.name, 'codex.exe');
            if (fs.existsSync(p)) candidates.push(p);
          }
        }
      } catch {}
    }
    // 2. ~/.codex/plugins/.plugin-appserver/codex.exe
    const appServerExe = path.join(codexHome, 'plugins', '.plugin-appserver', 'codex.exe');
    if (fs.existsSync(appServerExe)) candidates.push(appServerExe);
  } else if (process.platform === 'darwin') {
    const macPaths = [
      '/Applications/Codex.app/Contents/Resources/codex',
      path.join(home, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
      path.join(codexHome, 'plugins', '.plugin-appserver', 'codex'),
    ];
    for (const p of macPaths) {
      if (fs.existsSync(p)) candidates.push(p);
    }
  } else {
    const linuxPaths = [
      path.join(codexHome, 'plugins', '.plugin-appserver', 'codex'),
      path.join(home, '.local', 'bin', 'codex'),
    ];
    for (const p of linuxPaths) {
      if (fs.existsSync(p)) candidates.push(p);
    }
  }

  if (candidates.length === 0) return null;
  // 按修改时间降序优先选最新版本
  candidates.sort((a, b) => {
    try {
      return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
    } catch {
      return 0;
    }
  });
  return candidates[0];
}

/**
 * 检查命令是否在 PATH 中存在
 */
function findCommandInPath(cmdName) {
  try {
    const checker = process.platform === 'win32' ? 'where.exe' : 'which';
    const res = spawnSync(checker, [cmdName], { encoding: 'utf8', windowsHide: true, timeout: 2500 });
    if (res.status === 0 && res.stdout) {
      const first = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first && fs.existsSync(first)) return first;
    }
  } catch {}
  return null;
}

/**
 * 定位本机可执行的 codex 命令（支持：环境变量 / config.toml / Desktop 内置二进制 / 全局 PATH；无 CLI 时返回 null）
 */
export function resolveCodexExecutable(catalog) {
  if (process.env.CODEX_AUTO_ROUTER_DISABLE_CLI === '1') {
    return null;
  }
  if (process.env.CODEX_CLI_PATH && fs.existsSync(process.env.CODEX_CLI_PATH)) {
    return { command: process.env.CODEX_CLI_PATH, useShell: false, source: 'env:CODEX_CLI_PATH' };
  }
  if (catalog?.codex_cli_path && fs.existsSync(catalog.codex_cli_path)) {
    return { command: catalog.codex_cli_path, useShell: false, source: 'config.toml:CODEX_CLI_PATH' };
  }
  const defaults = readCodexUserDefaults();
  if (defaults.codex_cli_path && fs.existsSync(defaults.codex_cli_path)) {
    return { command: defaults.codex_cli_path, useShell: false, source: 'config.toml:CODEX_CLI_PATH' };
  }

  const desktopBin = findCodexDesktopBinary();
  if (desktopBin) {
    return { command: desktopBin, useShell: false, source: 'codex-desktop-embedded' };
  }

  if (process.platform === 'win32') {
    const npmCmd = path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'codex.cmd');
    if (fs.existsSync(npmCmd)) {
      return { command: npmCmd, useShell: true, source: 'npm-global:codex.cmd' };
    }
    const inPath = findCommandInPath('codex.cmd') || findCommandInPath('codex.exe');
    if (inPath) {
      return { command: inPath, useShell: /\.cmd$/i.test(inPath), source: 'PATH' };
    }
    return null;
  }

  const inPath = findCommandInPath('codex');
  if (inPath) {
    return { command: inPath, useShell: false, source: 'PATH' };
  }
  return null;
}

/**
 * 解析当前可用的 API 端点与 Key（兼容插件配置 / ~/.codex/config.toml 自定义 model_providers / OPENAI_API_KEY / ~/.codex/auth.json）
 */
export function resolveApiCredentials(config) {
  const defaults = readCodexUserDefaults();
  const apiCfg = config?.api || {};

  const keyEnvName =
    (apiCfg.api_key_env && apiCfg.api_key_env.trim()) ||
    defaults.provider_env_key ||
    'OPENAI_API_KEY';

  let apiKey = (process.env[keyEnvName] || process.env.OPENAI_API_KEY || '').trim();
  let keySource = apiKey ? `env:${process.env[keyEnvName] ? keyEnvName : 'OPENAI_API_KEY'}` : null;

  // 若环境变量无 Key，尝试读取 ~/.codex/auth.json 中保存的 OPENAI_API_KEY
  if (!apiKey) {
    const authPath = path.join(getCodexHome(), 'auth.json');
    if (fs.existsSync(authPath)) {
      try {
        const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
        if (typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim()) {
          apiKey = auth.OPENAI_API_KEY.trim();
          keySource = 'codex-auth.json:OPENAI_API_KEY';
        }
      } catch {}
    }
  }

  const baseUrl = (
    apiCfg.base_url ||
    defaults.provider_base_url ||
    process.env.OPENAI_BASE_URL ||
    'https://api.openai.com/v1'
  ).replace(/\/+$/, '');

  const wireApi =
    apiCfg.wire_api && apiCfg.wire_api !== 'auto'
      ? apiCfg.wire_api
      : defaults.provider_wire_api || 'auto';

  const isLocalEndpoint = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(baseUrl);

  return {
    available: Boolean(apiKey || isLocalEndpoint),
    api_key: apiKey,
    key_source: keySource || (isLocalEndpoint ? 'local-no-key' : null),
    base_url: baseUrl,
    wire_api: wireApi,
    provider_name: defaults.model_provider || (apiCfg.base_url ? 'custom-api' : 'openai'),
  };
}

/**
 * 检测本机 OAuth 订阅 / API Key / CLI 与 Desktop 二进制能力，返回统一诊断摘要
 */
export function detectRuntimeCapabilities(config, catalog) {
  const cliExec = resolveCodexExecutable(catalog);
  const apiCreds = resolveApiCredentials(config);

  const authPath = path.join(getCodexHome(), 'auth.json');
  let hasOauthSession = false;
  if (fs.existsSync(authPath)) {
    try {
      const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      hasOauthSession = Boolean(auth.tokens || auth.access_token || auth.auth_mode === 'chatgpt');
    } catch {}
  }

  const mode = config?.backend || 'auto';
  let activeBackend = 'none';
  if (mode === 'api') {
    activeBackend = apiCreds.available ? 'api' : cliExec ? 'codex-cli' : 'none';
  } else if (mode === 'codex-cli') {
    activeBackend = cliExec ? 'codex-cli' : apiCreds.available ? 'api' : 'none';
  } else {
    // auto：优先 Codex CLI / Desktop 内置二进制（完整 OAuth 订阅 + 工具沙箱），无二进制则无缝回退 HTTP API
    activeBackend = cliExec ? 'codex-cli' : apiCreds.available ? 'api' : 'none';
  }

  return {
    configured_backend: mode,
    active_backend: activeBackend,
    cli_available: Boolean(cliExec),
    cli_source: cliExec?.source || null,
    cli_path: cliExec?.command || null,
    oauth_detected: hasOauthSession,
    api_available: apiCreds.available,
    api_provider: apiCreds.provider_name,
    api_base_url: apiCreds.base_url,
    api_key_source: apiCreds.key_source,
  };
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
  const execInfo = resolveCodexExecutable(before);
  if (!execInfo) {
    return {
      refreshed: false,
      reason: '本机未检测到 codex 可执行文件，已直接使用当前缓存或 API 直连模式（可通过 /v1/models 或自定义模型名调用）。',
      catalog: before,
    };
  }
  const { command, useShell } = execInfo;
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
  const routingMode = config?.routing_mode === 'manual' ? 'manual' : 'auto';
  const isManualLocked = routingMode === 'manual' && typeof config.manual_model === 'string' && config.manual_model.trim().length > 0;

  const resolvedTier = isManualLocked
    ? 'manual'
    : requestedModel
      ? 'auto'
      : tier && tiers[tier]
        ? tier
        : 'balanced';
  const tierSpec = tiers[resolvedTier] || tiers.balanced || { model: 'gpt-6.2-sol', reasoning_effort: 'medium' };

  let targetModel = isManualLocked
    ? config.manual_model.trim()
    : (requestedModel || tierSpec.model || catalog.default_model || 'gpt-6.2-sol').trim();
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

  // 推理强度解析优先级：手动模式锁定 > 显式参数 > 个人模型偏好 model_effort_overrides > tier 配置 > 模型默认
  let targetEffort = (
    (isManualLocked ? config.manual_reasoning_effort : null) ||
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
    routing_mode: routingMode,
    tier: resolvedTier,
    model: targetModel,
    reasoning_effort: targetEffort,
    context_window: matched?.context_window || 272000,
    fallback_used: fallbackUsed,
    fallback_reason: fallbackReason,
  };
}
