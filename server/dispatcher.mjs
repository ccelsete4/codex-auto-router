import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  buildChildEnv,
  loadModelCatalog,
  refreshModelCatalog,
  resolveCodexExecutable,
  resolveModelSelection,
} from './catalog.mjs';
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
 * 使用 `codex exec --ignore-user-config --ephemeral --json` 派发任务并采集全量真实遥测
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
  const outFile = path.join(
    os.tmpdir(),
    `codex-auto-router-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.txt`
  );

  const { command, useShell } = resolveCodexExecutable(catalog);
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

  const runId = crypto.randomBytes(4).toString('hex');
  const startedAt = Date.now();
  activeRuns.set(runId, {
    id: runId,
    model: selection.model,
    reasoning_effort: selection.reasoning_effort,
    tier: selection.tier,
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
    reason: typeof reason === 'string' ? reason.trim() : '',
    telemetry: null,
  });

  let execResult;
  try {
    execResult = await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const child = spawn(command, args, {
        cwd: workingDir,
        env: childEnv,
        shell: useShell,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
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
        resolve({ exitCode: -1, timedOut, stdout, stderr: `${stderr}\n${err.message}` });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? -1, timedOut, stdout, stderr });
      });

      child.stdin.write(task, 'utf8');
      child.stdin.end();
    });
  } finally {
    activeRuns.delete(runId);
  }

  const durationMs = Date.now() - startedAt;
  const durationSec = Math.max(0.1, Math.round((durationMs / 1000) * 10) / 10);

  let finalMessage = '';
  if (fs.existsSync(outFile)) {
    try {
      finalMessage = fs.readFileSync(outFile, 'utf8').trim();
    } catch {
      finalMessage = '';
    } finally {
      try {
        fs.unlinkSync(outFile);
      } catch {
        // ignore
      }
    }
  }

  const parsedJsonl = parseCodexJsonl(execResult.stdout);
  if (!finalMessage && parsedJsonl.finalText) {
    finalMessage = parsedJsonl.finalText;
  }

  const usage = parsedJsonl.usage || {};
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

  const ok = !execResult.timedOut && execResult.exitCode === 0 && finalMessage.length > 0;

  const historyEntry = {
    timestamp: new Date().toISOString(),
    ok,
    tier: selection.tier,
    model: selection.model,
    reasoning_effort: selection.reasoning_effort,
    sandbox: resolvedSandbox,
    reason: typeof reason === 'string' ? reason.trim() : '',
    fallback_used: selection.fallback_used,
    duration_ms: durationMs,
    telemetry,
    exit_code: execResult.exitCode,
    timed_out: execResult.timedOut,
    task_preview: task.trim().slice(0, 120),
  };
  appendRouteHistory(historyEntry);

  // 更新最终遥测到 live-state.json，顶部 HUD 立即刷新 t/s、耗时、上下文环形占比与 Token 明细
  writeLiveState({
    updated_at: new Date().toISOString(),
    running_count: runningSnapshot.running_count,
    started_at_ms: null,
    ok,
    model: selection.model,
    reasoning_effort: selection.reasoning_effort,
    tier: selection.tier,
    reason: historyEntry.reason,
    telemetry,
  });

  const stderrTail = execResult.stderr.trim().slice(-1500);

  if (!ok) {
    return {
      ok: false,
      ...selection,
      sandbox: resolvedSandbox,
      reason: historyEntry.reason,
      duration_ms: durationMs,
      running_count: runningSnapshot.running_count,
      telemetry,
      status_line: statusLine,
      exit_code: execResult.exitCode,
      timed_out: execResult.timedOut,
      error: execResult.timedOut
        ? `路由子任务执行超时（>${resolvedTimeoutSec}s）。`
        : `路由子任务执行失败（exit_code=${execResult.exitCode}）。`,
      output: finalMessage,
      stderr_tail: stderrTail,
    };
  }

  return {
    ok: true,
    ...selection,
    sandbox: resolvedSandbox,
    reason: historyEntry.reason,
    duration_ms: durationMs,
    running_count: runningSnapshot.running_count,
    telemetry,
    status_line: statusLine,
    output: finalMessage,
  };
}
