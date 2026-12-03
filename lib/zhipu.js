const BASE = process.env.ZHIPU_BASE || 'https://open.bigmodel.cn/api/paas/v4';

/** 用 getter 惰性读取，避免模块加载早于 .env 注入 */
export const MODELS = {
  get fast() {
    return process.env.MODEL_FAST || 'glm-4.6';
  },
  get deep() {
    return process.env.MODEL_DEEP || 'glm-5.3';
  },
  get utility() {
    return process.env.MODEL_UTILITY || 'glm-4-flash';
  },
};

function authHeader() {
  const key = process.env.ZHIPU_API_KEY;
  if (!key) throw new Error('服务端未配置 ZHIPU_API_KEY');
  return { Authorization: `Bearer ${key}` };
}

/** 联网搜索（独立接口，结果可直接展示给用户做引用） */
export async function webSearch(query, { count = 6, recency = 'noLimit' } = {}) {
  if (!query) return [];
  const res = await fetch(`${BASE}/web_search`, {
    method: 'POST',
    headers: { ...authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      search_query: String(query).slice(0, 70),
      search_engine: 'search_std',
      search_intent: false,
      count,
      search_recency_filter: recency,
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`web_search ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
  return (data.search_result || []).map((r) => ({
    title: r.title,
    link: r.link,
    content: r.content,
    media: r.media,
    date: r.publish_date,
  }));
}

/** 非流式调用（用于记忆抽取这类后台任务） */
export async function chatOnce({ model, messages, temperature = 0.6, maxTokens = 1200, jsonMode = false }) {
  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
    stream: false,
  };
  if (jsonMode) body.response_format = { type: 'json_object' };

  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { ...authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`chat ${res.status}: ${t.slice(0, 300)}`);
  }
  const data = await res.json();
  const msg = data.choices?.[0]?.message || {};
  return { content: msg.content || '', reasoning: msg.reasoning_content || '', usage: data.usage };
}

/**
 * 流式调用，产出 SSE 文本块。
 * 返回一个 async generator，yield 纯文本增量。
 */
export async function* chatStream({ model, messages, temperature = 0.7, maxTokens = 2000 }) {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { ...authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: true,
    }),
    signal: AbortSignal.timeout(120_000),
  });

  if (!res.ok) {
    const t = await res.text();
    throw new Error(`stream ${res.status}: ${t.slice(0, 300)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const obj = JSON.parse(payload);
        const delta = obj.choices?.[0]?.delta;
        if (delta?.content) yield delta.content;
      } catch {
        /* 忽略半包 */
      }
    }
  }
}
