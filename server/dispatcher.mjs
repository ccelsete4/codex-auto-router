import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  buildChildEnv,
  detectRuntimeCapabilities,
  loadModelCatalog,
  refreshModelCatalog,
  resolveApiCredentials,
  resolveCodexExecutable,
  resolveModelSelection,
} from './catalog.mjs';
import { dispatchViaHttpApi } from './api-client.mjs';
import { appendRouteHistory, loadRouterConfig, writeLiveState } from './config.mjs';

// 实时追踪当前正在运行中的路由派发任务（支持并发监控）
const activeRuns = new Map();

export function getActiveRunsSnapshot() {
  const list = [];
  const now = Date.now();
  for (const run of activeRuns.values()) {
    list.push({
      id: run.id,
      model: run.model,
      reasoning_effort: run.reasoning_effort,
      tier: run.tier,
      elapsed_s: Math.round(((now - run.startedAt) / 1000) * 10) / 10,
      task_preview: run.task_preview,
    });
  }
  return {
    running_count: list.length,
    running_tasks: list,
  };
}

function formatCompactTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1000000) return `${(n / 1000000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatStatusLine({ running_count, model, reasoning_effort, telemetry }) {
  const tps = telemetry?.tokens_per_sec ?? 0;
  const dur = telemetry?.duration_s ?? 0;
  const ctxPct = telemetry?.context_percent ?? 0;
  const inTok = formatCompactTokens(telemetry?.input_tokens ?? 0);
  const outTok = formatCompactTokens((telemetry?.output_tokens ?? 0) + (telemetry?.reasoning_output_tokens ?? 0));
  const cachePct = telemetry?.cache_hit_percent ?? 0;
  return `[● ${running_count} 运行中 | ${model} (${reasoning_effort}) | ${tps.toFixed(1)} t/s | ${dur.toFixed(1)}s | ctx ${ctxPct.toFixed(1)}% (in ${inTok} · cache ${cachePct}% · out ${outTok})]`;
}

/**
 * 解析 `codex exec --json` 输出的 JSONL 事件流，提取最终回答文本与真实 Token 用量
 */
function parseCodexJsonl(rawStdout) {
  let finalText = '';
  let usage = null;
  let threadId = null;

  for (const rawLine of rawStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'thread.started' && ev.thread_id) {
        threadId = ev.thread_id;
      } else if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
        finalText = ev.item.text.trim();
      } else if (ev.type === 'turn.completed' && ev.usage && typeof ev.usage === 'object') {
        usage = ev.usage;
      }
    } catch {
      // 跳过非 JSON 行
    }
  }
  return { finalText, usage, threadId };
}

/**
 * 按目标模型与档位匹配分模型专属规则（by_model 精确匹配优先，by_tier 兜底）
 */
export function resolveModelRule({ model, tier, config, applyOverride }) {
  const enabled = typeof applyOverride === 'boolean' ? applyOverride : config?.model_rules_enabled !== false;
  if (!enabled) {
    return { applied: false, source: 'disabled', rule_text: '' };
  }

  const rules = config?.model_rules || {};
  const byModel = rules.by_model || {};
  const byTier = rules.by_tier || {};

  if (model && typeof byModel[model] === 'string' && byModel[model].trim()) {
    return { applied: true, source: `by_model:${model}`, rule_text: byModel[model].trim() };
  }
  if (tier && typeof byTier[tier] === 'string' && byTier[tier].trim()) {
    return { applied: true, source: `by_tier:${tier}`, rule_text: byTier[tier].trim() };
  }
  return { applied: false, source: 'none', rule_text: '' };
}

/**
 * 使用双引擎（codex exec / 纯 HTTP API）派发任务并采集全量真实遥测
 */
export async function dispatchToModel({
  task,
  tier,
  model,
  reasoning_effort,
  reason,
  cwd,
  sandbox,
  timeout_sec,
  backend,
  apply_model_rules,
  refresh_before_dispatch = false,
}) {
  const currentDepth = Number.parseInt(process.env.CODEX_AUTO_ROUTER_DEPTH || '0', 10);
  if (Number.isFinite(currentDepth) && currentDepth >= 1) {
    return {
      ok: false,
      error: '检测到嵌套路由调用（CODEX_AUTO_ROUTER_DEPTH >= 1），已拦截以防止无限递归。请直接在当前模型完成任务。',
    };
  }

  if (typeof task !== 'string' || !task.trim()) {
    return { ok: false, error: '参数 task 不能为空，请提供完整的任务指令与必要上下文。' };
  }

  const config = loadRouterConfig();
  let catalog = loadModelCatalog(config.cache_max_age_hours);

  if (refresh_before_dispatch && catalog.cache_stale) {
    const refreshRes = await refreshModelCatalog({
      force: false,
      maxAgeHours: config.cache_max_age_hours,
    });
    catalog = refreshRes.catalog;
  }

  const selection = resolveModelSelection({
    requestedModel: model,
    requestedEffort: reasoning_effort,
    tier,
    config,
    catalog,
  });

  const resolvedSandbox =
    sandbox === 'workspace-write' || sandbox === 'read-only'
      ? sandbox
      : config.default_sandbox || 'read-only';

  const resolvedTimeoutSec =
    Number.isFinite(timeout_sec) && timeout_sec >= 10 && timeout_sec <= 900
      ? Math.floor(timeout_sec)
      : config.default_timeout_sec || 180;

  const workingDir = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
  const effectiveConfig =
    backend === 'auto' || backend === 'codex-cli' || backend === 'api'
      ? { ...config, backend }
      : config;
  const runtimeCaps = detectRuntimeCapabilities(effectiveConfig, catalog);
  const chosenBackend = runtimeCaps.active_backend;
  const modelRule = resolveModelRule({
    model: selection.model,
    tier: selection.tier,
    config: effectiveConfig,
    applyOverride: apply_model_rules,
  });
  const effectiveTask = modelRule.applied
    ? `<model_rules model="${selection.model}" source="${modelRule.source}">\n${modelRule.rule_text}\n</model_rules>\n\n${task}`
    : task;

  if (chosenBackend === 'none') {
    return {
      ok: false,
      ...selection,
      error:
        '未检测到可用的 Codex 可执行文件（CLI 或 Desktop 内置二进制），且未配置可用 API Key / 本地端点。请登录 Codex Desktop、安装 codex CLI，或通过 configure_router 配置 api.base_url / OPENAI_API_KEY。',
    };
  }

  const runId = crypto.randomBytes(4).toString('hex');
  const startedAt = Date.now();
  activeRuns.set(runId, {
    id: runId,
    model: selection.model,
    reasoning_effort: selection.reasoning_effort,
    tier: selection.tier,
    backend: chosenBackend,
    startedAt,
    task_preview: task.trim().slice(0, 80),
  });

  // 实时写入运行中状态，顶部 HUD 立即切换绿点与跳动秒表
  writeLiveState({
    updated_at: new Date().toISOString(),
    running_count: activeRuns.size,
    started_at_ms: startedAt,
    model: selection.model,
    reasoning_effort: selection.reasoning_effort,
    tier: selection.tier,
    backend_used: chosenBackend,
    reason: typeof reason === 'string' ? reason.trim() : '',
    telemetry: null,
  });

  let finalMessage = '';
  let usage = {};
  let exitCode = 0;
  let timedOut = false;
  let stderrTail = '';
  let backendDetail = chosenBackend;
  let apiError = null;

  try {
    if (chosenBackend === 'api') {
      const creds = resolveApiCredentials(effectiveConfig);
      const apiRes = await dispatchViaHttpApi({
        task: effectiveTask,
        model: selection.model,
        reasoning_effort: selection.reasoning_effort,
        credentials: creds,
        timeoutSec: resolvedTimeoutSec,
      });
      finalMessage = apiRes.output || '';
      usage = apiRes.usage || {};
      timedOut = Boolean(apiRes.timed_out);
      exitCode = apiRes.ok ? 0 : apiRes.status || -1;
      backendDetail = `api:${apiRes.wire_api_used}`;
      apiError = apiRes.error || null;
      stderrTail = apiError || '';
    } else {
      const outFile = path.join(
        os.tmpdir(),
        `codex-auto-router-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.txt`
      );
      const execInfo = resolveCodexExecutable(catalog);
      backendDetail = `codex-cli:${execInfo.source}`;
      const args = [
        'exec',
        '--ignore-user-config',
        '--ephemeral',
        '--skip-git-repo-check',
        '--json',
        '-m',
        selection.model,
        '-c',
        `model_reasoning_effort="${selection.reasoning_effort}"`,
        '-c',
        'approval_policy="never"',
        '-s',
        resolvedSandbox,
        '-C',
        workingDir,
        '-o',
        outFile,
        '-',
      ];

      const childEnv = buildChildEnv({
        CODEX_AUTO_ROUTER_DEPTH: String((Number.isFinite(currentDepth) ? currentDepth : 0) + 1),
      });

      const execResult = await new Promise((resolve) => {
        let stdout = '';
        let stderr = '';
        let isTimedOut = false;

        const child = spawn(execInfo.command, args, {
          cwd: workingDir,
          env: childEnv,
          shell: execInfo.useShell,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        const timer = setTimeout(() => {
          isTimedOut = true;
          try {
            child.kill('SIGTERM');
          } catch {}
          setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {}
          }, 3000);
        }, resolvedTimeoutSec * 1000);

        child.stdout.on('data', (chunk) => {
          if (stdout.length < 250000) stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
          if (stderr.length < 20000) stderr += chunk.toString('utf8');
        });

        child.on('error', (err) => {
          clearTimeout(timer);
          resolve({ exitCode: -1, timedOut: isTimedOut, stdout, stderr: `${stderr}\n${err.message}` });
        });

        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ exitCode: code ?? -1, timedOut: isTimedOut, stdout, stderr });
        });

        child.stdin.write(effectiveTask, 'utf8');
        child.stdin.end();
      });

      exitCode = execResult.exitCode;
      timedOut = execResult.timedOut;
      stderrTail = execResult.stderr.trim().slice(-1500);

      if (fs.existsSync(outFile)) {
        try {
          finalMessage = fs.readFileSync(outFile, 'utf8').trim();
        } catch {
          finalMessage = '';
        } finally {
          try {
            fs.unlinkSync(outFile);
          } catch {}
        }
      }

      const parsedJsonl = parseCodexJsonl(execResult.stdout);
      if (!finalMessage && parsedJsonl.finalText) {
        finalMessage = parsedJsonl.finalText;
      }
      usage = parsedJsonl.usage || {};
    }
  } finally {
    activeRuns.delete(runId);
  }

  const durationMs = Date.now() - startedAt;
  const durationSec = Math.max(0.1, Math.round((durationMs / 1000) * 10) / 10);

  const inputTokens = Number(usage.input_tokens || 0);
  const cachedInputTokens = Number(usage.cached_input_tokens || 0);
  const outputTokens = Number(usage.output_tokens || 0);
  const reasoningTokens = Number(usage.reasoning_output_tokens || 0);
  const totalOutTokens = outputTokens + reasoningTokens;
  const contextWindow = selection.context_window || 272000;
  const contextPercent = Math.min(100, Math.round((inputTokens / contextWindow) * 1000) / 10);
  const cacheHitPercent = inputTokens > 0 ? Math.round((cachedInputTokens / inputTokens) * 100) : 0;
  const tokensPerSec =
    durationMs > 0 && totalOutTokens > 0 ? Math.round((totalOutTokens / (durationMs / 1000)) * 10) / 10 : 0;

  const telemetry = {
    duration_ms: durationMs,
    duration_s: durationSec,
    tokens_per_sec: tokensPerSec,
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    cache_hit_percent: cacheHitPercent,
    output_tokens: outputTokens,
    reasoning_output_tokens: reasoningTokens,
    context_window: contextWindow,
    context_percent: contextPercent,
  };

  const runningSnapshot = getActiveRunsSnapshot();
  const statusLine = formatStatusLine({
    running_count: runningSnapshot.running_count,
    model: selection.model,
    reasoning_effort: selection.reasoning_effort,
    telemetry,
  });

  const ok = !timedOut && exitCode === 0 && finalMessage.length > 0;

  const historyEntry = {
    timestamp: new Date().toISOString(),
    ok,
    routing_mode: selection.routing_mode,
    tier: selection.tier,
    model: selection.model,
    reasoning_effort: selection.reasoning_effort,
    backend_used: backendDetail,
    rule_applied: modelRule.applied,
    rule_source: modelRule.source,
    sandbox: chosenBackend === 'api' ? 'none (http-api)' : resolvedSandbox,
    reason: typeof reason === 'string' ? reason.trim() : '',
    fallback_used: selection.fallback_used,
    duration_ms: durationMs,
    telemetry,
    exit_code: exitCode,
    timed_out: timedOut,
    task_preview: task.trim().slice(0, 120),
  };
  appendRouteHistory(historyEntry);

  // 更新最终遥测到 live-state.json，顶部 HUD 立即刷新 t/s、耗时、上下文环形占比与 Token 明细
  writeLiveState({
    updated_at: new Date().toISOString(),
    running_count: runningSnapshot.running_count,
    started_at_ms: null,
    ok,
    routing_mode: selection.routing_mode,
    model: selection.model,
    reasoning_effort: selection.reasoning_effort,
    tier: selection.tier,
    backend_used: backendDetail,
    reason: historyEntry.reason,
    telemetry,
  });

  if (!ok) {
    return {
      ok: false,
      ...selection,
      backend_used: backendDetail,
      rule_applied: modelRule.applied,
      rule_source: modelRule.source,
      sandbox: historyEntry.sandbox,
      reason: historyEntry.reason,
      duration_ms: durationMs,
      running_count: runningSnapshot.running_count,
      telemetry,
      status_line: statusLine,
      exit_code: exitCode,
      timed_out: timedOut,
      error:
        apiError ||
        (timedOut
          ? `路由子任务执行超时（>${resolvedTimeoutSec}s）。`
          : `路由子任务执行失败（exit_code=${exitCode}）。`),
      output: finalMessage,
      stderr_tail: stderrTail,
    };
  }

  return {
    ok: true,
    ...selection,
    backend_used: backendDetail,
    rule_applied: modelRule.applied,
    rule_source: modelRule.source,
    sandbox: historyEntry.sandbox,
    reason: historyEntry.reason,
    duration_ms: durationMs,
    running_count: runningSnapshot.running_count,
    telemetry,
    status_line: statusLine,
    output: finalMessage,
  };
}
