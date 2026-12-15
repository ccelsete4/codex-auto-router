#!/usr/bin/env node
// 端到端自测脚本：
// 1. 验证 UserPromptSubmit Hook 正常注入与 CODEX_AUTO_ROUTER_DEPTH=1 防递归静默。
// 2. 验证 MCP Server stdio 握手（initialize / tools/list / list_route_profiles）。
// 3. 验证防递归拦截逻辑。
// 4. 可选（传 --live）：执行一次真实的轻量路由派发（tier: "fast"），验证 OAuth 复用与回传。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, '..');
const hookScript = path.join(pluginRoot, 'hooks', 'prompt-router-hint.mjs');
const serverScript = path.join(pluginRoot, 'server', 'index.mjs');
const runLive = process.argv.includes('--live');

function testHook() {
  console.log('1) 测试 UserPromptSubmit Hook 正常提示与防递归...');
  const normal = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ prompt: '帮我分析一下这个架构方案' }),
    encoding: 'utf8',
    env: { ...process.env, CODEX_AUTO_ROUTER_DEPTH: '0' },
  });
  assert.equal(normal.status, 0, `Hook 正常执行失败: ${normal.stderr}`);
  const normalOut = JSON.parse(normal.stdout);
  assert.equal(normalOut.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
  assert.ok(
    normalOut.hookSpecificOutput?.additionalContext?.includes('gpt-6.3-astra(默认effort=medium'),
    `Hook 上下文未包含预期动态模型偏好: ${normal.stdout}`
  );
  console.log('   ✔ 正常模式动态主力模型 Hook 注入通过:', normalOut.hookSpecificOutput.additionalContext.slice(0, 110) + '...');

  const refreshCmd = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ prompt: '/route refresh' }),
    encoding: 'utf8',
    env: { ...process.env, CODEX_AUTO_ROUTER_DEPTH: '0' },
  });
  assert.equal(refreshCmd.status, 0);
  const refreshOut = JSON.parse(refreshCmd.stdout);
  assert.ok(refreshOut.hookSpecificOutput?.additionalContext?.includes('refresh_models'));
  console.log('   ✔ /route refresh 快捷指令 Hook 通过');

  // 使用临时隔离 CODEX_HOME 测试 /route manual 与 /route auto，避免污染用户本地真实配置
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-router-hook-'));
  try {
    const manualCmd = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ prompt: '/route manual gpt-6.3-astra medium' }),
      encoding: 'utf8',
      env: { ...process.env, CODEX_HOME: tmpHome, CODEX_AUTO_ROUTER_DEPTH: '0' },
    });
    assert.equal(manualCmd.status, 0);
    const manualOut = JSON.parse(manualCmd.stdout);
    assert.ok(manualOut.hookSpecificOutput?.additionalContext?.includes('routing_mode=manual'));
    assert.ok(manualOut.hookSpecificOutput?.additionalContext?.includes('gpt-6.3-astra(medium)'));

    const manualPrompt = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ prompt: '正常对话测试' }),
      encoding: 'utf8',
      env: { ...process.env, CODEX_HOME: tmpHome, CODEX_AUTO_ROUTER_DEPTH: '0' },
    });
    assert.equal(manualPrompt.status, 0);
    const manualPromptOut = JSON.parse(manualPrompt.stdout);
    assert.ok(manualPromptOut.hookSpecificOutput?.additionalContext?.includes('codex-auto-router=MANUAL'));

    const autoCmd = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ prompt: '/route auto' }),
      encoding: 'utf8',
      env: { ...process.env, CODEX_HOME: tmpHome, CODEX_AUTO_ROUTER_DEPTH: '0' },
    });
    assert.equal(autoCmd.status, 0);
    const autoOut = JSON.parse(autoCmd.stdout);
    assert.ok(autoOut.hookSpecificOutput?.additionalContext?.includes('routing_mode=auto'));
    console.log('   ✔ /route manual & /route auto 快捷指令与状态提示 Hook 通过');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  const nested = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ prompt: '子进程测试' }),
    encoding: 'utf8',
    env: { ...process.env, CODEX_AUTO_ROUTER_DEPTH: '1' },
  });
  assert.equal(nested.status, 0, `Hook 防递归执行失败: ${nested.stderr}`);
  const nestedOut = JSON.parse(nested.stdout);
  assert.deepEqual(nestedOut, {}, `防递归模式应返回空对象，实际: ${nested.stdout}`);
  console.log('   ✔ 防递归模式（DEPTH=1）静默通过');
}

function callMcpSession(requests, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverScript], {
      cwd: pluginRoot,
      env: { ...process.env, CODEX_AUTO_ROUTER_NO_HUD: '1', ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    const responses = new Map();
    const expectedIds = requests.filter((r) => r.id !== undefined).map((r) => r.id);

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP 测试超时。stderr=${stderrBuf}`));
    }, 120000);

    child.stderr.on('data', (d) => {
      stderrBuf += d.toString('utf8');
    });

    child.stdout.on('data', (d) => {
      stdoutBuf += d.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined) {
          responses.set(msg.id, msg);
        }
      }
      if (expectedIds.every((id) => responses.has(id))) {
        clearTimeout(timer);
        child.stdin.end();
        child.kill();
        resolve({ responses, stderrBuf });
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + '\n');
    }
  });
}

async function testMcpProtocol() {
  console.log('2) 测试 MCP Server 握手与工具列表 / 模型目录解析...');
  const { responses } = await callMcpSession([
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke-test', version: '0.1.0' } },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_route_profiles', arguments: {} } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'refresh_models', arguments: { force: false } } },
    { jsonrpc: '2.0', id: 5, method: 'resources/list', params: {} },
  ]);

  const initRes = responses.get(1);
  assert.equal(initRes.result?.serverInfo?.name, 'codex-auto-router');

  const tools = responses.get(2).result?.tools || [];
  const toolNames = tools.map((t) => t.name);
  assert.deepEqual(toolNames, [
    'refresh_models',
    'list_route_profiles',
    'route_dispatch',
    'configure_router',
    'get_route_stats',
  ]);
  assert.equal(tools.find((t) => t.name === 'route_dispatch')?._meta, undefined);
  console.log('   ✔ MCP 握手与 5 个工具注册通过（对话流无弹窗卡片）:', toolNames.join(', '));

  const profilePayload = JSON.parse(responses.get(3).result.content[0].text);
  assert.equal(profilePayload.auto_select, true);
  assert.equal(profilePayload.model_effort_overrides['gpt-6.3-astra'], 'medium');
  assert.ok(Array.isArray(profilePayload.active_models) && profilePayload.active_models.length > 0);
  console.log(
    `   ✔ 动态模型目录解析通过（主力模型数=${profilePayload.active_models.length}，总模型数=${profilePayload.all_available_models.length}）`
  );

  const refreshPayload = JSON.parse(responses.get(4).result.content[0].text);
  assert.ok(Array.isArray(refreshPayload.active_models) && refreshPayload.active_models.length > 0);
  console.log(`   ✔ refresh_models 工具校验通过（fetched_at=${refreshPayload.fetched_at}）`);

  const resources = responses.get(5).result?.resources || [];
  assert.deepEqual(resources, []);
  console.log('   ✔ 对话流内联卡片已关闭，遥测统一由顶部 HUD 展示');
}

async function testMcpRecursionGuard() {
  console.log('3) 测试 MCP route_dispatch 防递归拦截...');
  const { responses } = await callMcpSession(
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'route_dispatch',
          arguments: { task: '你好', reason: '递归拦截测试', tier: 'fast' },
        },
      },
    ],
    { CODEX_AUTO_ROUTER_DEPTH: '1' }
  );

  const res = responses.get(1).result;
  assert.equal(res.isError, true);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.ok, false);
  assert.ok(body.error.includes('防'));
  console.log('   ✔ 防递归拦截生效:', body.error);
}

async function testZeroCliHttpApiEngine() {
  console.log('4) 测试无 CLI 环境下的纯 HTTP API 引擎（/responses 与 /chat/completions 自动回退）...');

  // Mock Server A: 支持 OpenAI /v1/responses，并回显收到的 input 供校验分模型规则注入开关
  const receivedInputs = [];
  const serverA = http.createServer((req, res) => {
    if (req.url === '/v1/responses' && req.method === 'POST') {
      let bodyStr = '';
      req.on('data', (c) => (bodyStr += c.toString('utf8')));
      req.on('end', () => {
        try {
          const parsed = JSON.parse(bodyStr);
          receivedInputs.push(parsed.input || '');
        } catch {}
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            output_text: 'MOCK_RESPONSES_OK',
            usage: {
              input_tokens: 12000,
              input_tokens_details: { cached_tokens: 9000 },
              output_tokens: 120,
              output_tokens_details: { reasoning_tokens: 30 },
            },
          })
        );
      });
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  // Mock Server B: 不支持 /v1/responses（404），仅支持 /v1/chat/completions（模拟第三方 OpenAI-Compatible Provider）
  const serverB = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'MOCK_CHAT_FALLBACK_OK' } }],
          usage: {
            prompt_tokens: 8000,
            prompt_tokens_details: { cached_tokens: 4000 },
            completion_tokens: 80,
          },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((r) => serverA.listen(0, '127.0.0.1', r));
  await new Promise((r) => serverB.listen(0, '127.0.0.1', r));

  try {
    const portA = serverA.address().port;
    const portB = serverB.address().port;

    // 4a. 禁用 CLI，验证 /v1/responses 直连 + 分模型规则开启（注入 <model_rules>）与关闭（原样透传）
    const resA = await callMcpSession(
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'route_dispatch',
            arguments: {
              model: 'gpt-6-luna',
              reasoning_effort: 'low',
              reason: '零 CLI Responses API + 规则开启测试',
              task: 'ping',
              backend: 'api',
              apply_model_rules: true,
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'route_dispatch',
            arguments: {
              model: 'gpt-6-luna',
              reasoning_effort: 'low',
              reason: '零 CLI Responses API + 规则关闭测试',
              task: 'ping',
              backend: 'api',
              apply_model_rules: false,
            },
          },
        },
      ],
      {
        CODEX_AUTO_ROUTER_DISABLE_CLI: '1',
        OPENAI_API_KEY: 'test-mock-key',
        OPENAI_BASE_URL: `http://127.0.0.1:${portA}/v1`,
      }
    );
    const bodyA = JSON.parse(resA.responses.get(1).result.content[0].text);
    assert.equal(bodyA.ok, true, `Responses API 测试失败: ${JSON.stringify(bodyA)}`);
    assert.equal(bodyA.backend_used, 'api:responses');
    assert.equal(bodyA.rule_applied, true);
    assert.equal(bodyA.rule_source, 'by_model:gpt-6-luna');
    assert.ok(receivedInputs[0]?.includes('<model_rules model="gpt-6-luna"'), '规则开启时未注入 <model_rules>');

    const bodyAOff = JSON.parse(resA.responses.get(2).result.content[0].text);
    assert.equal(bodyAOff.ok, true);
    assert.equal(bodyAOff.rule_applied, false);
    assert.equal(bodyAOff.rule_source, 'disabled');
    assert.equal(receivedInputs[1], 'ping', '规则关闭时应完全原样透传 task');
    console.log(`   ✔ 零 CLI /v1/responses 与分模型规则开/关双路径通过（开启=${bodyA.rule_source}, 关闭=原样透传）`);

    // 4b. 禁用 CLI，验证 /v1/responses 404 时自动回退 /v1/chat/completions
    const resB = await callMcpSession(
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'route_dispatch',
            arguments: {
              model: 'gpt-6.2-sol',
              reasoning_effort: 'medium',
              reason: '零 CLI Chat Completions 回退测试',
              task: 'ping',
            },
          },
        },
      ],
      {
        CODEX_AUTO_ROUTER_DISABLE_CLI: '1',
        OPENAI_API_KEY: 'test-mock-key',
        OPENAI_BASE_URL: `http://127.0.0.1:${portB}/v1`,
      }
    );
    const bodyB = JSON.parse(resB.responses.get(1).result.content[0].text);
    assert.equal(bodyB.ok, true, `Chat 回退测试失败: ${JSON.stringify(bodyB)}`);
    assert.equal(bodyB.backend_used, 'api:chat_completions');
    assert.equal(bodyB.output, 'MOCK_CHAT_FALLBACK_OK');
    assert.equal(bodyB.telemetry.cache_hit_percent, 50);
    console.log(`   ✔ 零 CLI /v1/chat/completions 自动回退通过（backend=${bodyB.backend_used}, cache=${bodyB.telemetry.cache_hit_percent}%）`);
    // 4c. 验证手动模式锁定模型与推理强度（使用隔离 CODEX_HOME，不改动真实用户配置）
    const tmpMcpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-router-mcp-'));
    try {
      const resManual = await callMcpSession(
        [
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'configure_router',
              arguments: {
                routing_mode: 'manual',
                manual_model: 'gpt-6.3-astra',
                manual_reasoning_effort: 'medium',
              },
            },
          },
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'route_dispatch',
              arguments: {
                model: 'gpt-6-luna',
                reasoning_effort: 'low',
                reason: '手动锁定模式强制校验',
                task: 'ping',
                backend: 'api',
              },
            },
          },
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: {
              name: 'configure_router',
              arguments: { routing_mode: 'auto' },
            },
          },
        ],
        {
          CODEX_HOME: tmpMcpHome,
          CODEX_AUTO_ROUTER_DISABLE_CLI: '1',
          OPENAI_API_KEY: 'test-mock-key',
          OPENAI_BASE_URL: `http://127.0.0.1:${portA}/v1`,
        }
      );
      const bodyManual = JSON.parse(resManual.responses.get(2).result.content[0].text);
      assert.equal(bodyManual.ok, true, `手动锁定模式执行失败: ${JSON.stringify(bodyManual)}`);
      assert.equal(bodyManual.routing_mode, 'manual');
      assert.equal(bodyManual.model, 'gpt-6.3-astra');
      assert.equal(bodyManual.reasoning_effort, 'medium');
      const bodyRestored = JSON.parse(resManual.responses.get(3).result.content[0].text);
      assert.equal(bodyRestored.config.routing_mode, 'auto');
      console.log('   ✔ 手动选模型锁定（manual_model 强制覆盖传参）与切回自动路由通过');
    } finally {
      fs.rmSync(tmpMcpHome, { recursive: true, force: true });
    }
  } finally {
    serverA.close();
    serverB.close();
  }
}

async function testLiveDispatch() {
  console.log('5) 执行真实轻量路由派发测试（tier=fast -> gpt-6-luna / low）...');
  const { responses } = await callMcpSession([
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'route_dispatch',
        arguments: {
          tier: 'fast',
          reason: '端到端自测：极简算术题走轻量快速档位',
          task: '请只回复数字：17 + 25 = ? 不要输出任何多余文字。',
          sandbox: 'read-only',
          timeout_sec: 90,
        },
      },
    },
  ]);

  const res = responses.get(1).result;
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.ok, true, `真实派发失败: ${JSON.stringify(body, null, 2)}`);
  assert.ok(body.telemetry && body.telemetry.input_tokens > 0, `未采集到真实 Token 遥测: ${JSON.stringify(body.telemetry)}`);
  assert.ok(typeof body.status_line === 'string' && body.status_line.includes('t/s'), `未生成状态条: ${body.status_line}`);
  console.log(`   ✔ 真实派发成功！${body.status_line} 输出="${body.output}"`);
}

async function main() {
  testHook();
  await testMcpProtocol();
  await testMcpRecursionGuard();
  await testZeroCliHttpApiEngine();
  if (runLive) {
    await testLiveDispatch();
  } else {
    console.log('提示：传入 --live 可额外执行一次真实的 codex exec 轻量路由派发测试。');
  }
  console.log('\n全部自测通过！');
}

main().catch((err) => {
  console.error('\n自测失败:', err);
  process.exit(1);
});
