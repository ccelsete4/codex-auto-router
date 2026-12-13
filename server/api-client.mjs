// 零外部依赖的 OpenAI Responses / Chat Completions 直连引擎
// 适用于：无 codex CLI 环境、使用 OPENAI_API_KEY、或配置了自定义 OpenAI-Compatible Provider（OpenRouter / DeepSeek / Ollama 等）。

function extractResponsesText(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const chunks = [];
  for (const item of data.output || []) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.text === 'string') chunks.push(item.text);
    for (const c of item.content || []) {
      if (c && typeof c.text === 'string') chunks.push(c.text);
    }
  }
  return chunks.join('\n').trim();
}

function normalizeUsage(rawUsage) {
  const u = rawUsage && typeof rawUsage === 'object' ? rawUsage : {};
  const inputTokens = Number(u.input_tokens ?? u.prompt_tokens ?? 0);
  const cachedInputTokens = Number(
    u.cached_input_tokens ??
      u.input_tokens_details?.cached_tokens ??
      u.prompt_tokens_details?.cached_tokens ??
      0
  );
  const outputTokens = Number(u.output_tokens ?? u.completion_tokens ?? 0);
  const reasoningTokens = Number(
    u.reasoning_output_tokens ??
      u.output_tokens_details?.reasoning_tokens ??
      u.completion_tokens_details?.reasoning_tokens ??
      0
  );
  return {
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    output_tokens: outputTokens,
    reasoning_output_tokens: reasoningTokens,
  };
}

async function postJson(url, headers, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, json, text, timedOut: false };
  } catch (err) {
    const timedOut = err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      json: null,
      text: timedOut ? 'Request aborted due to timeout' : String(err?.message || err),
      timedOut,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 通过纯 HTTP API 执行一次路由任务（优先 /responses，不支持时自动回退 /chat/completions）
 */
export async function dispatchViaHttpApi({
  task,
  model,
  reasoning_effort,
  credentials,
  timeoutSec = 180,
}) {
  const baseUrl = (credentials?.base_url || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const headers = {
    'Content-Type': 'application/json',
  };
  if (credentials?.api_key) {
    headers.Authorization = `Bearer ${credentials.api_key}`;
  }

  const timeoutMs = Math.max(10000, timeoutSec * 1000);
  const wireMode = credentials?.wire_api || 'auto';

  // 1. 尝试 OpenAI Responses API (/responses)
  if (wireMode === 'auto' || wireMode === 'responses') {
    const responsesUrl = `${baseUrl}/responses`;
    const body = {
      model,
      input: task,
    };
    if (reasoning_effort && reasoning_effort !== 'none') {
      body.reasoning = { effort: reasoning_effort };
    }

    const res = await postJson(responsesUrl, headers, body, timeoutMs);
    if (res.ok && res.json) {
      return {
        ok: true,
        wire_api_used: 'responses',
        endpoint: responsesUrl,
        output: extractResponsesText(res.json),
        usage: normalizeUsage(res.json.usage),
        status: res.status,
        timed_out: false,
      };
    }

    // 显式指定 responses 或遇到鉴权错误/超时时直接返回失败；遇到 404/405/400/501 且 auto 模式则回退 chat/completions
    const shouldFallback =
      wireMode === 'auto' &&
      !res.timedOut &&
      (res.status === 404 || res.status === 405 || res.status === 400 || res.status === 501);

    if (!shouldFallback) {
      return {
        ok: false,
        wire_api_used: 'responses',
        endpoint: responsesUrl,
        output: '',
        usage: normalizeUsage(null),
        status: res.status,
        timed_out: res.timedOut,
        error: res.timedOut
          ? `HTTP Responses API 请求超时（>${timeoutSec}s）`
          : `HTTP Responses API 调用失败（HTTP ${res.status}）: ${(res.text || '').slice(0, 400)}`,
      };
    }
  }

  // 2. Chat Completions API (/chat/completions)
  const chatUrl = `${baseUrl}/chat/completions`;
  const chatBody = {
    model,
    messages: [{ role: 'user', content: task }],
  };
  if (reasoning_effort && reasoning_effort !== 'none') {
    chatBody.reasoning_effort = reasoning_effort;
  }

  const chatRes = await postJson(chatUrl, headers, chatBody, timeoutMs);
  if (chatRes.ok && chatRes.json) {
    const msgContent = chatRes.json.choices?.[0]?.message?.content;
    const output =
      typeof msgContent === 'string'
        ? msgContent.trim()
        : Array.isArray(msgContent)
          ? msgContent.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n').trim()
          : '';
    return {
      ok: true,
      wire_api_used: 'chat_completions',
      endpoint: chatUrl,
      output,
      usage: normalizeUsage(chatRes.json.usage),
      status: chatRes.status,
      timed_out: false,
    };
  }

  return {
    ok: false,
    wire_api_used: 'chat_completions',
    endpoint: chatUrl,
    output: '',
    usage: normalizeUsage(null),
    status: chatRes.status,
    timed_out: chatRes.timedOut,
    error: chatRes.timedOut
      ? `HTTP Chat Completions API 请求超时（>${timeoutSec}s）`
      : `HTTP Chat Completions API 调用失败（HTTP ${chatRes.status}）: ${(chatRes.text || '').slice(0, 400)}`,
  };
}
